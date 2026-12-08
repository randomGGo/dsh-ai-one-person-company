import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { createUpdateMaintenance } from '../src/host/update-maintenance.mjs';
import { updateQueueCheckpoint } from '../src/host/live-update-queue.mjs';
import { liveRotationMarker, liveRotationReviewMarker, liveUpdateHoldPath, readLiveUpdateHold } from '../src/shared/live-update-hold.mjs';
import { SessionLifecycle } from '../src/host/session-lifecycle.mjs';
import { installWorkbenchLlmRequestScheduler, createRequestSlotPool } from '../src/host/llm-request-scheduler.mjs';
import { installOptionalWorkbenchSessionToolGate } from '../src/host/session-tool-gate.mjs';
import { createNativeTaskRequestProjection, authorizeCurrentNativeTaskRequest } from '../src/host/native-task-request-identity.mjs';
import { buildTaskContinuationEvidence } from '../src/client/task-continuation.mjs';
import { createGoalWorkflowService, goalWorkflowRequestIdFor } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { createGoalWorkflowChangeDriver } from '../src/host/goal-workflow-change-driver.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';
import { handoffInput, queryFollowupInput } from '../src/client/schemas.mjs';
import { createManagedSessionHistoryProjection } from '../src/host/managed-session-history-projection.mjs';

const stores = [];
const directories = [];
const provider = 'synthetic-provider';
const defaultModel = 'synthetic-default-model';
const selectedProvider = 'synthetic-agent-provider';
const selectedModel = 'synthetic-agent-model';
const linkedPath = '02-项目档案/合成项目/任务资料.md';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function remoteProductActionCodecs() {
  const source = fs.readFileSync(new URL('../src/client/remote.mjs', import.meta.url), 'utf8');
  const anyObjectStart = source.indexOf('const anyObject =');
  const stringArgStart = source.indexOf('const stringArg =', anyObjectStart);
  const productActionStart = source.indexOf('const productActionInput =');
  const executionConcurrencyStart = source.indexOf('const executionConcurrencyInput =', productActionStart);
  if ([anyObjectStart, stringArgStart, productActionStart, executionConcurrencyStart].some((index) => index < 0)) {
    throw new Error('remote-codec-factory-source-not-found');
  }
  const factories = `${source.slice(anyObjectStart, stringArgStart)}\n${source.slice(productActionStart, executionConcurrencyStart)}\nreturn { jsonResult, productActionInput };`;
  return new Function('z', factories)(z);
}

function createRuntime({ modelSelector = true } = {}) {
  const agents = new Map();
  const sessionTitles = new Map();
  let automaticTitleRequests = 0;
  const llmHandlers = [];
  const guards = [];
  const preExecuteHandlers = [];
  let initiator = null;
  const initiatorContext = new AsyncLocalStorage();
  const agentRegistry = {
    get: (id) => agents.get(id),
    currentInitiator: () => initiatorContext.getStore() ?? initiator,
    withInitiator(agent, operation) { return initiatorContext.run(agent, operation); },
    setInitiator(agent) { initiator = agent; },
  };
  const ctx = {
    inject(dependencies, callback) {
      const cleanup = dependencies.includes('llm')
        ? callback({ agents: agentRegistry })
        : callback({ tools: { guard(guard) { guards.push(guard); return () => guards.splice(guards.indexOf(guard), 1); } },
          on(name, handler) {
            if (name !== 'tools/pre-execute') throw new Error(`unexpected-tool-host-event:${name}`);
            preExecuteHandlers.push(handler);
            return () => preExecuteHandlers.splice(preExecuteHandlers.indexOf(handler), 1);
          } });
      return { dispose: async () => cleanup?.() };
    },
    on(name, handler) {
      if (name !== 'llm/stream') throw new Error(`unexpected-host-event:${name}`);
      llmHandlers.push(handler);
      return () => llmHandlers.splice(llmHandlers.indexOf(handler), 1);
    },
  };
  const sessionTitle = {
    get(session) { return sessionTitles.get(session.id) ?? null; },
    set(session, title, kind = 'fallback') { sessionTitles.set(session.id, { title, source: { kind } }); },
    rename(session, title) {
      const snapshot = { title, source: { kind: 'user' } };
      sessionTitles.set(session.id, snapshot);
      return snapshot;
    },
    onUserMessage(session) {
      if (sessionTitles.get(session.id)?.source?.kind === 'user') return;
      automaticTitleRequests += 1;
    },
  };
  return {
    ctx, agentRegistry, agents, guards, sessionTitle,
    get automaticTitleRequests() { return automaticTitleRequests; },
    makeAgent(sessionId) {
      const toolDefinitions = new Map();
      const handlers = new Map();
      const agent = { id: sessionId, session: null, handlers,
        ctx: {
          on(name, handler) {
            const list = handlers.get(name) ?? [];
            list.push(handler);
            handlers.set(name, list);
            return () => list.splice(list.indexOf(handler), 1);
          },
          tools: {
            modeFor: () => 'native',
            restrict: vi.fn(() => vi.fn()),
            register(definition) { toolDefinitions.set(definition.name, definition); return () => toolDefinitions.delete(definition.name); },
            get: (name, owner) => owner === agent ? toolDefinitions.get(name) : undefined,
          },
        },
      };
      const session = { id: sessionId, header: { id: sessionId, parentSession: null }, seq: 0, turn: 0, events: [],
        config: { provider, model: defaultModel }, requestHeader: () => ({ config: session.config ?? null }) };
      agent.session = session;
      if (modelSelector) agent.model = {
        current: () => session.config,
        select: route => { session.config = { ...route }; },
      };
      agent.whenIdle = async () => {};
      agents.set(sessionId, agent);
      return agent;
    },
    async request(agent, turn) {
      const handler = agent.handlers.get('agent/request')?.at(-1);
      if (!handler) throw new Error('agent-request-hook-not-installed');
      return handler({ turn, session: agent.session }, async () => agent.session.config);
    },
    async stream(agent, options, next) {
      const handler = llmHandlers.at(-1);
      if (!handler) throw new Error('llm-stream-hook-not-installed');
      return agentRegistry.withInitiator(agent, async () => {
        const stream = handler({ ...options, provider: options.provider, model: options.model }, next);
        const items = [];
        for await (const item of stream) items.push(item);
        return items;
      });
    },
  };
}

function createSessionController(runtime) {
  const sessions = new Map();
  const promptEntered = deferred();
  const prompts = [];
  const promptWaiters = [];
  let createCount = 0;
  const promptResults = new Map();
  const followGateQueue = [];
  let firstFollowGate = null;
  let followCount = 0;
  return {
    prompts,
    promptEntered: promptEntered.promise,
    get createCount() { return createCount; },
    get followCount() { return followCount; },
    async create({ sessionId }) {
      createCount += 1;
      const agent = runtime.makeAgent(sessionId);
      const events = [{ type: 'session/open', seq: 0, data: {} }];
      const nextSeq = () => (agent.session.seq += 1);
      sessions.set(sessionId, { agent, events, nextSeq });
      return { sessionId };
    },
    prompt(request) {
      prompts.push(request);
      const session = sessions.get(request.sessionId);
      if (!session) throw new Error('fake-session-not-found');
      const turn = ++session.agent.session.turn;
      const events = [
        { type: 'turn/start', seq: session.nextSeq(), data: { turn } },
        { type: 'user/message', seq: session.nextSeq(), data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } },
      ];
      for (const event of events) {
        session.events.push(event);
        const prior = projections.get(request.sessionId);
        if (prior) projections.set(request.sessionId, { ...prior, state: prior.definition.apply(prior.state, event) });
      }
      runtime.sessionTitle.onUserMessage(session.agent.session);
      const entry = { request, agent: session.agent };
      promptEntered.resolve(entry);
      for (const waiter of [...promptWaiters]) {
        if (!waiter.predicate || waiter.predicate(entry)) {
          promptWaiters.splice(promptWaiters.indexOf(waiter), 1);
          waiter.resolve(entry);
        }
      }
      return new Promise((resolve) => { promptResults.set(request.sessionId, resolve); });
    },
    async *follow({ address }, signal) {
      const session = sessions.get(address.sessionId);
      if (!session) throw new Error('fake-session-not-found');
      followCount += 1;
      const events = [...session.events];
      yield { type: 'snapshot', cursor: events.at(-1)?.seq ?? 0, hasMore: false, records: events.map((event) => ({ type: 'event', event })) };
      const gate = followGateQueue.shift() ?? (firstFollowGate && followCount === 1 ? firstFollowGate : null);
      if (gate) {
        gate.started.resolve();
        const outcome = await gate.release.promise;
        if (outcome?.error) throw outcome.error;
        for (const frame of outcome?.frames ?? []) yield frame;
        return;
      }
      if (signal.aborted) return;
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    },
    async page() { return { records: [], hasMore: false }; },
    waitForPrompt(predicate) {
      const existing = prompts.map((request) => ({ request, agent: sessions.get(request.sessionId)?.agent }))
        .find((entry) => !predicate || predicate(entry));
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => promptWaiters.push({ predicate, resolve }));
    },
    acceptPrompt(sessionId = null) {
      const targets = sessionId ? [sessionId] : [...promptResults.keys()];
      for (const id of targets) { promptResults.get(id)?.({ accepted: true }); promptResults.delete(id); }
    },
    getAgent(sessionId) { return sessions.get(sessionId)?.agent ?? null; },
    setFirstFollowGate(gate) { firstFollowGate = gate; followCount = 0; },
    setNextFollowGate(gate) { followGateQueue.push(gate); },
    appendEvents(sessionId, events) {
      const session = sessions.get(sessionId);
      if (!session) throw new Error('fake-session-not-found');
      for (const item of events) {
        const event = { ...item, seq: session.nextSeq() };
        session.events.push(event);
        const prior = projections.get(sessionId);
        if (prior) projections.set(sessionId, { ...prior, state: prior.definition.apply(prior.state, event) });
      }
    },
  };
}

const projections = new Map();
const managedSessionHistoryProjection = createManagedSessionHistoryProjection({ z });
const managedSessionHistories = new Map();

async function fixture({ modelSelection = null, maxModelRequests = 3, readiness = true,
  instructions = '只依据冻结任务和获准档案片段。', allowArchiveExcerpts = true, query = false, noCardQuery = false,
  pendingTerminalRequest = false, modelSelector = true } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-text-product-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  ensureDefaultOrganization(store);
  const runtime = createRuntime({ modelSelector });
  const sessionController = createSessionController(runtime);
  let executor = null;
  const terminalErrors = [];
  const projection = createNativeTaskRequestProjection({ z });
  const stateOf = (sessionId) => projections.get(sessionId)?.state ?? null;
  const authorizeNativeTaskRequest = ({ agent, handoffId, sessionId, requestId, turn }) => {
    const handoff = store.getHandoff(handoffId);
    const result = authorizeCurrentNativeTaskRequest({ agent, agentRegistry: runtime.agentRegistry, handoff,
      sessionId, requestId, promptIntentAt: handoff?.execution?.promptIntentAt, projectionState: stateOf(sessionId) });
    return result.authorized && (turn === undefined || result.turn === turn);
  };
  const modelCatalog = {
    default: { provider, model: defaultModel },
    groups: [
      { id: provider, name: provider, models: [{ id: defaultModel, name: defaultModel }] },
      { id: selectedProvider, name: selectedProvider, models: [{ id: selectedModel, name: selectedModel }] },
    ],
  };
  let modelCatalogOverride = null;
  const product = await createDesktopProduct({ store, stateDir,
  getModelCatalog: (...args) => modelCatalogOverride ? modelCatalogOverride(...args) : Promise.resolve(modelCatalog),
  agentRegistry: runtime.agentRegistry, defineTool: (definition) => definition, sessionController,
  getManagedSessionHistoryState: (sessionId) => managedSessionHistories.get(sessionId) ?? null,
  sessionCwd: stateDir, resolveNativeTaskRequest: (input) => authorizeNativeTaskRequest({
    ...input, agent: runtime.agentRegistry.get(input.sessionId),
  }), resolveAgentContext: (request) => executor?.resolveAgentContext(request) ?? null,
  resolveCurrentAgentContext: (request) => executor?.resolveCurrentAgentContext(request) ?? null });
  const archiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'native-text-archive-'));
  directories.push(archiveRoot);
  fs.mkdirSync(path.join(archiveRoot, path.dirname(linkedPath)), { recursive: true });
  fs.writeFileSync(path.join(archiveRoot, ...linkedPath.split('/')), 'SYNTHETIC_PRIVATE_MARKER: task-one-only', 'utf8');
  await product.archiveWorkspace.bindArchiveLocation(archiveRoot);
  const location = await product.archiveWorkspace.getArchiveLocation();
  const card = store.saveCard({ title: '合成Native任务', projectName: '合成项目', description: '核对已授权资料' });
  const employee = await store.createAgent({ name: '合成原生员工', projectName: noCardQuery ? null : '合成项目', description: '只读当前任务授权资料',
    instructions, archiveGrants: [{ path: '02-项目档案/合成项目', archiveBindingId: location.bindingId, operations: ['read'] }] });
  if (!noCardQuery) store.saveCard({ ...card, responsibleAgentId: employee.id });
  await product.archiveWorkspace.saveCardArchiveLink(card.id, linkedPath);
  if (modelSelection) store.db.prepare(`INSERT INTO workbench_agent_model_selections(agent_id,provider_id,model_id,updated_at)
    VALUES(?,?,?,?)`).run(employee.id, modelSelection.provider, modelSelection.model, new Date().toISOString());
  const handoffRequest = { requestId: randomUUID(),
    goal: noCardQuery ? '请解释一个普通概念' : '读取当前任务的获准档案片段并总结',
    cardId: noCardQuery ? null : card.id, agentId: employee.id,
    ...(query ? { query: true, ...(noCardQuery ? { queryScope: { version: 1, kind: 'question-only' } } : {}) } : {}) };
  let handoff;
  if (noCardQuery) {
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const owner = new (createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase }))({
      invocation: { peer: { principal: { kind: 'owner' } } },
    }, store, executor, product);
    handoff = await owner.createHandoff(handoffInput().parse(handoffRequest));
  } else handoff = store.createHandoff(handoffRequest);
  if (pendingTerminalRequest) store.createExecutionPermissionRequest({ handoffId: handoff.id, tools: ['terminal'],
    terminalCommands: [['git', 'status']], directories: ['workspace'], domains: [], sideEffects: ['read_only'] });
  const preview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id }]);
  const grant = await product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: handoff.id,
    expectedPreviewDigest: allowArchiveExcerpts ? preview.previewDigestWithArchive : preview.previewDigestWithoutArchive,
    expiresAt: Date.now() + 60_000, maxModelRequests, allowArchiveExcerpts }]);
  const authorizeStreamRequest = async ({ agent, options }, attemptId) => {
    const binding = store.getNativeModelRequestBinding(agent?.session?.id);
    if (!binding || !authorizeNativeTaskRequest({ agent, handoffId: binding.handoffId, sessionId: agent.session.id, requestId: binding.requestId })) {
      return { authorized: false, covered: true };
    }
    return product.authorizeNativeModelRequest({ attemptId, sessionId: agent.session.id, requestId: binding.requestId,
      provider: options?.provider, model: options?.model });
  };
  let scheduler;
  const sessionLifecycle = new SessionLifecycle({ store, sessionController, agentRegistry: runtime.agentRegistry,
    contextGovernance: product.contextGovernance, authorizeHistoryRead: (args) => product.authorizeSessionHistoryRead(args) });
  executor = new HandoffExecutor({ store, sessionController, cwd: stateDir, agentRegistry: runtime.agentRegistry,
    sessionTitle: runtime.sessionTitle,
    defineTool: (definition) => definition,
    createUserMessage: (message) => message, boundContextSummary: (summary) => summary,
    resolveExecutionModel: (...args) => product.resolveExecutionModel(...args), contextGovernance: product.contextGovernance, sessionLifecycle,
    additionalAgentTools: product.additionalAgentTools, authorizeNativeModelRoute: product.authorizeNativeModelRoute,
    loadTaskMemoryForPrompt: product.loadTaskMemoryForPrompt, authorizeNativeToolOperation: product.authorizeNativeToolOperation,
    verifyManagedSessionReuse: (args) => product.verifyManagedSessionReuse?.(args) ?? false,
    getGoalWorkflowDecisionContext: product.getGoalWorkflowDecisionContext,
    resolveAdditionalAgentContext: product.resolveAdditionalAgentContext,
    onHandoffTerminal: async (handoffId) => {
      try { return await product.goalWorkflowContinuation.onTerminal(handoffId); }
      catch (error) { terminalErrors.push(error?.message ?? String(error)); throw error; }
    },
    authorizeNativeTaskRequest, getNativeExecutionReadiness: () => ({ toolsReady: readiness, modelHookReady: readiness,
      nativeAuthorizationReady: readiness && scheduler?.isNativeAuthorizationReady() === true, requestIdentityReady: readiness }) });
  product.attachExecutor(executor);
  scheduler = installWorkbenchLlmRequestScheduler(runtime.ctx, store, { pool: createRequestSlotPool(1),
    authorizeModelRequest: authorizeStreamRequest,
    resolveVerifiedModelRoute: ({ agent }) => {
      const binding = store.getNativeModelRequestBinding(agent?.session?.id);
      if (!binding) return null;
      const authorization = store.getNativeTextAuthorization(binding.handoffId);
      if (!authorization || authorization.authorizationId !== binding.authorizationId || authorization.status !== 'active') return null;
      return { verified: true, provider: authorization.provider, model: authorization.model };
    } });
  const toolGate = installOptionalWorkbenchSessionToolGate(runtime.ctx, store, {
    allowTrustedInternal: (exec) => executor.allowsGovernanceToolExecution(exec),
  });
  return { stateDir, archiveRoot, store, runtime, product, sessionController, executor, scheduler, toolGate, employee, card, handoff, grant,
    projection, projections, stateOf, authorizeNativeTaskRequest, terminalErrors,
    setModelCatalogOverride(override) { modelCatalogOverride = override; } };
}

async function addTask(f, { name, linkedPath: documentPath, contents }) {
  fs.mkdirSync(path.join(f.archiveRoot, path.dirname(documentPath)), { recursive: true });
  fs.writeFileSync(path.join(f.archiveRoot, ...documentPath.split('/')), contents, 'utf8');
  const card = f.store.saveCard({ title: `${name}Native任务`, projectName: '合成项目', description: `只读${name}资料` });
  const location = await f.product.archiveWorkspace.getArchiveLocation();
  const employee = await f.store.createAgent({ name: `${name}原生员工`, projectName: '合成项目', description: '只读当前任务授权资料',
    instructions: '只依据冻结任务和获准档案片段。', archiveGrants: [{ path: '02-项目档案/合成项目', archiveBindingId: location.bindingId, operations: ['read'] }] });
  f.store.saveCard({ ...card, responsibleAgentId: employee.id });
  await f.product.archiveWorkspace.saveCardArchiveLink(card.id, documentPath);
  const handoff = f.store.createHandoff({ requestId: randomUUID(), goal: `读取${name}授权资料`, cardId: card.id, agentId: employee.id });
  const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id }]);
  const grant = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: handoff.id,
    expectedPreviewDigest: preview.previewDigestWithArchive, expiresAt: Date.now() + 60_000,
    maxModelRequests: 3, allowArchiveExcerpts: true }]);
  return { card, employee, handoff, grant };
}

async function createControlledIntakeFixture(f, scheduleId) {
  const owner = (method, args = []) => f.product.invokeOwnerAction(method, args);
  const previewInput = { cardId: f.card.id, allowArchiveExcerpts: false, expiresAt: Date.now() + 10 * 60_000,
    maxPatrols: 2, maxDispatches: 1, maxModelRequests: 2 };
  const preview = await owner('previewCeoControlledPatrolGrant', [previewInput]);
  const grant = await owner('issueCeoControlledPatrolGrant', [{ ...previewInput, expectedPreviewDigest: preview.previewDigest }]);
  let scheduleRow;
  f.product.setDshScheduleService({
    async create(sessionId) { scheduleRow = { id: scheduleId, sessionId, status: 'active', lastDelivery: null }; return scheduleRow; },
    async catalog() { return scheduleRow ? [scheduleRow] : []; },
    async delete() { return { deleted: true }; },
  });
  const schedule = await owner('createCeoControlledSchedule', [{ selector: { every_seconds: 3600 }, maxOccurrences: 2, grantId: grant.grantId }]);
  f.store.createHandoff({ requestId: randomUUID(), goal: '合成受控巡查状态变化', cardId: f.card.id, agentId: f.employee.id });
  const intakeSessionId = f.product.getCeoScheduleIntakeState().sessionId;
  const intakeAgent = f.runtime.agentRegistry.get(intakeSessionId);
  const preStep = intakeAgent.handlers.get('agent/pre-step')?.at(-1);
  expect(preStep).toBeTypeOf('function');
  return { owner, grant, schedule, scheduleRow, intakeSessionId, intakeAgent, preStep };
}

async function deliverControlledIntake(controlled, messageId, signal = new AbortController().signal) {
  const intake = controlled.preStep({ agent: controlled.intakeAgent,
    messages: [{ id: messageId, source: { kind: 'schedule' } }], signal }, async () => {
    throw new Error('controlled-schedule-intake-must-not-call-next');
  });
  for (let attempt = 0; attempt < 50 && !controlled.intakeAgent.handlers.get('schedule/changed')?.length; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const listeners = [...(controlled.intakeAgent.handlers.get('schedule/changed') ?? [])];
  if (!listeners.length) throw new Error('controlled-schedule-change-listener-missing');
  controlled.scheduleRow.lastDelivery = { messageId, scheduledAt: new Date(Date.now() + 1000).toISOString() };
  for (const listener of listeners) listener();
  return intake;
}

async function waitForPrompt(f, starting) {
  return Promise.race([f.sessionController.promptEntered, starting.then((result) => {
    throw new Error(`executor-finished-before-prompt:${result?.execution?.status ?? result?.status ?? 'unknown'}`);
  })]);
}

async function waitForMatchingPrompt(f, starting, predicate) {
  return Promise.race([f.sessionController.waitForPrompt(predicate), starting.then((result) => {
    throw new Error(`executor-finished-before-prompt:${result?.execution?.status ?? result?.status ?? 'unknown'}:${result?.execution?.error ?? result?.blockedReason ?? ''}`);
  })]);
}

function projectPromptRequest(f, agent, request, turn = 1) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: request.requestId } } },
  ];
  f.projections.set(agent.session.id, { definition: f.projection,
    state: events.reduce((state, event) => f.projection.apply(state, event), f.projection.init({ id: agent.session.id }, 0)) });
}

afterEach(async () => {
  projections.clear();
  managedSessionHistories.clear();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Native text host product integration', () => {
  it('continues a restored original task with a newly selected model and one text-only request', async () => {
    const previousModel = { provider, model: defaultModel };
    const currentModel = { provider: selectedProvider, model: selectedModel };
    const f = await fixture({ allowArchiveExcerpts: false, modelSelection: previousModel });
    const followGate = { started: deferred(), release: deferred() };
    try {
      const originalTaskId = randomUUID();
      const checkpoint = { stage: '合成首段已复核', progress: '已核对首段交付的三项记录', nextStep: '从第二段整理两项待办',
        blockers: ['第二段口径待核对'], verifiedReferences: [{ path: '00-入口/合成首段.md', digest: 'c'.repeat(64) }] };
      const recovered = f.store.restoreArchiveHandoff({ originalTaskId, cardId: f.card.id, agentId: f.employee.id,
        goal: '按原编号继续整理记录', sourceBindingId: 'synthetic-restored-binding',
        sourceManifestDigest: 'a'.repeat(64), evidenceDigest: 'b'.repeat(64),
        createdAt: '2026-12-08T12:00:00.000Z', checkpoint });
      expect(recovered.execution).toMatchObject({ status: 'pending', queue: null, sessionId: null, requestId: null });
      expect(f.store.getNativeTextAuthorization(originalTaskId)).toBeNull();
      await f.product.invokeOwnerAction('setDshAgentModel', [{ agentId: f.employee.id, expectedSelection: previousModel, selection: currentModel }]);
      const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: originalTaskId }]);
      const grant = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: originalTaskId,
        expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 1, allowArchiveExcerpts: false }]);
      expect(grant).toMatchObject({ ...currentModel, allowArchiveExcerpts: false, allowDshFileTools: false });

      f.sessionController.setNextFollowGate(followGate);
      const starting = f.executor.start(originalTaskId);
      const { request, agent } = await waitForMatchingPrompt(f, starting, ({ request }) =>
        request.content.map(item => item.text).join('\n').includes(checkpoint.nextStep));
      const content = request.content.map(item => item.text).join('\n');
      expect(content).toContain(JSON.stringify(checkpoint));
      expect(content).not.toContain('SYNTHETIC_PRIVATE_MARKER');
      expect(agent.ctx.tools.restrict).toHaveBeenCalledWith({ allow: [] });
      projectPromptRequest(f, agent, request);
      const route = await f.runtime.request(agent, 1);
      expect(route).toMatchObject(currentModel);
      const response = '合成续作已整理第二段两项待办';
      await f.runtime.stream(agent, route, () => (async function* () { yield response; })());
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      await followGate.started.promise;
      followGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: response, metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      const completed = { id: originalTaskId, execution: { status: 'completed', sessionId: request.sessionId, result: { summary: response } } };
      await vi.waitFor(() => expect(f.store.getHandoff(originalTaskId)).toMatchObject(completed));
      await expect(f.executor.start(originalTaskId)).resolves.toMatchObject(completed);
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.sessionController.createCount).toBe(1);
      expect(f.store.getNativeTextAuthorization(originalTaskId).modelRequests).toBe(1);
    } finally {
      f.sessionController.acceptPrompt();
      followGate.release.resolve({ frames: [] });
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 15_000);


  it.each(['accepted', 'restored', 'cancelled', 'route changed'])('parks a started Native rotation and resumes only through the verified %s journal', async (outcome) => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 2 });
    const gate = { started: deferred(), release: deferred() };
    const nextGate = { started: deferred(), release: deferred() };
    const operationId = randomUUID();
    const oldBuild = '2026-12-08T20:00:00.000Z';
    const newBuild = '2026-12-08T21:00:00.000Z';
    const hold = liveUpdateHoldPath(f.stateDir);
    const journalDir = path.join(f.stateDir, 'safe-start');
    const journalPath = path.join(journalDir, 'live-active.json');
    fs.mkdirSync(journalDir, { recursive: true });
    const maintenance = createUpdateMaintenance({ readPersistentOperation: () => readLiveUpdateHold(f.stateDir) });
    f.executor.maintenance = maintenance;
    let journal = { formatVersion: 1, id: operationId, hostPid: process.pid, rotationProtocol: 1, phase: 'holding',
      previous: { buildTime: oldBuild }, candidate: { buildTime: newBuild } };
    const writeJournal = () => fs.writeFileSync(journalPath, JSON.stringify(journal));
    const call = (state, buildTime = oldBuild) => updateQueueCheckpoint({ store: f.store, operationId, state, buildTime,
      maintenance: { ...maintenance.status(), execution: f.executor.getUpdateMaintenanceActivity() },
      resolveExecutionRoute: f.product.resolveExecutionRoute,
      resumeParkedRotation: (binding) => f.executor.resumeParkedRotation(binding) });
    try {
      f.sessionController.setNextFollowGate(gate);
      const started = f.executor.start(f.handoff.id);
      const { request: source, agent: first } = await waitForPrompt(f, started);
      projectPromptRequest(f, first, source);
      f.sessionController.acceptPrompt(source.sessionId);
      await started;
      await gate.started.promise;
      const route = await f.runtime.request(first, 1);
      await f.runtime.stream(first, route, () => (async function* () { yield 'Synthetic stage one'; })());
      const checkpoint = f.product.contextGovernance.get(f.handoff.id);
      const saved = f.product.contextGovernance.saveCheckpoint({ handoffId: f.handoff.id, expectedVersion: checkpoint.version,
        stage: '首段核对', progress: '已完成合成第一阶段', nextStep: '从第二阶段继续', blockers: [], archiveDisposition: 'no-content-change' });
      const binding = f.store.getAgentSessionState({ taskId: f.handoff.id, employeeId: f.employee.id }).find((item) => item.isCurrent);
      const requestSwitch = first.ctx.tools.get('workbench_request_session_switch', first);
      await f.runtime.agentRegistry.withInitiator(first, () => requestSwitch.execute({ expectedBindingVersion: binding.bindingVersion,
        reason: 'Second phase of the same authorized task' }, { name: requestSwitch.name, agent: first }));

      writeJournal();
      fs.writeFileSync(hold, JSON.stringify({ version: 1, operationId, rotationProtocol: 1 }));
      maintenance.begin(operationId);
      const sourceEnd = { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } };
      f.sessionController.appendEvents(source.sessionId, [sourceEnd]);
      gate.release.resolve({ frames: [{ type: 'event', event: { seq: 3, ...sourceEnd } }] });
      await vi.waitFor(() => expect(f.executor.getUpdateMaintenanceActivity()).toMatchObject({ watches: 0, activeCount: 0, hasParkedRotations: true }));
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'interrupted', sessionId: source.sessionId,
        requestId: source.requestId, queue: { state: 'claimed', pauseReason: liveRotationMarker(operationId) } });
      expect(f.product.contextGovernance.get(f.handoff.id).version).toBe(saved.version);
      await f.executor.refresh(f.handoff.id);
      await vi.waitFor(() => expect(f.executor.watches.size).toBe(0));
      expect(f.sessionController.prompts).toHaveLength(1);
      await expect(call('resume')).rejects.toThrow('live-update-queue-checkpoint-hold-changed');
      const proof = await call('plan');
      expect(proof).toMatchObject({ count: 0, rotations: [{ handoffId: f.handoff.id, digest: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
      if (outcome !== 'cancelled') {
        journal = { ...journal, queueCheckpoint: proof };
        writeJournal();
        expect(await call('park')).toEqual(proof);
      }

      const unchanged = f.store.getNativeTextAuthorization(f.handoff.id);
      if (outcome === 'route changed') {
        f.setModelCatalogOverride(() => ({ default: { provider, model: 'unapproved-changed-model' },
          groups: [{ id: provider, name: provider, models: [{ id: 'unapproved-changed-model', name: 'Changed model' }] }] }));
      }
      const verifiedOutcome = outcome === 'route changed' ? 'accepted' : outcome;
      const runningBuild = verifiedOutcome === 'accepted' ? newBuild : oldBuild;
      journal = { ...journal, phase: 'verified', outcome: verifiedOutcome };
      writeJournal();
      fs.unlinkSync(hold);
      maintenance.end(operationId);
      f.sessionController.setNextFollowGate(nextGate);
      let manualStart;
      if (outcome === 'route changed') {
        expect(await call('resume', runningBuild)).toEqual({ status: 'settled', resumed: 0, needsReview: 1 });
        expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'interrupted', sessionId: source.sessionId,
          requestId: source.requestId, error: expect.stringContaining('原模型线路'), queue: { pauseReason: liveRotationReviewMarker(operationId) } });
        expect(await call('resume', runningBuild)).toEqual({ status: 'settled', resumed: 0, needsReview: 1 });
        expect(f.store.getNativeTextAuthorization(f.handoff.id)).toEqual(unchanged);
        expect(f.sessionController.prompts).toHaveLength(1);
        expect(f.sessionController.createCount).toBe(1);
        f.setModelCatalogOverride(null);
        const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
        expect(inspected.status).toBe('reviewable');
        const reviewed = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
          expectedEvidence: buildTaskContinuationEvidence(inspected.review), confirmOriginalResultReviewed: true }]);
        expect(reviewed.status).toBe('approved');
        manualStart = f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: reviewed.receiptId }]);
      } else {
        expect(await call('resume', runningBuild)).toEqual({ status: 'settled', resumed: 1, needsReview: 0 });
      }
      const { request: resumed, agent: next } = await f.sessionController.waitForPrompt(({ request }) => request.requestId !== source.requestId);
      expect(resumed.sessionId).not.toBe(source.sessionId);
      expect(resumed.content[0].text).toContain('从第二阶段继续');
      expect(resumed.content[0].text).toContain('已完成合成第一阶段');
      expect(await call('resume', runningBuild)).toEqual({ status: 'settled', resumed: 0, needsReview: 0 });
      projectPromptRequest(f, next, resumed);
      const nextRoute = await f.runtime.request(next, 1);
      await f.runtime.stream(next, nextRoute, () => (async function* () { yield 'Synthetic stage two'; })());
      f.sessionController.acceptPrompt(resumed.sessionId);
      if (manualStart) await expect(manualStart).resolves.toMatchObject({ status: 'started' });
      await nextGate.started.promise;
      nextGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: '{"version":1,"summary":"已从合成断点完成","metrics":[]}' }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      await vi.waitFor(() => expect(f.store.getHandoff(f.handoff.id)).toMatchObject({ id: f.handoff.id,
        execution: { status: 'completed', requestId: resumed.requestId, result: { summary: '已从合成断点完成' }, queue: { state: 'done' } } }));
      await f.executor.refresh(f.handoff.id);
      expect(f.sessionController.prompts).toHaveLength(2);
      expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ authorizationId: f.grant.authorizationId, modelRequests: 2 });
    } finally {
      f.sessionController.acceptPrompt();
      gate.release.resolve({ frames: [] });
      nextGate.release.resolve({ frames: [] });
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 15_000);

  it('pins a task title before the first Native prompt so DSH auto-title makes no extra model request', async () => {
    const f = await fixture({ allowArchiveExcerpts: false });
    const gate = { started: deferred(), release: deferred() };
    f.sessionController.setFirstFollowGate(gate);
    try {
      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      expect(f.runtime.sessionTitle.get(agent.session)).toEqual({ title: '合成Native任务', source: { kind: 'user' } });
      expect(f.runtime.automaticTitleRequests).toBe(0);
      projectPromptRequest(f, agent, request);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      await gate.started.promise;
    } finally {
      f.sessionController.acceptPrompt();
      gate.release.resolve({ frames: [] });
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 15_000);

  it.each(['fallback', 'provider'])('preserves an existing %s title and pins it before the first Native prompt', async (kind) => {
    const f = await fixture({ allowArchiveExcerpts: false });
    const gate = { started: deferred(), release: deferred() };
    const create = f.sessionController.create.bind(f.sessionController);
    f.sessionController.create = async (input) => {
      const result = await create(input);
      f.runtime.sessionTitle.set(f.sessionController.getAgent(input.sessionId).session, `已有${kind}标题`, kind);
      return result;
    };
    f.sessionController.setFirstFollowGate(gate);
    try {
      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      expect(f.runtime.sessionTitle.get(agent.session)).toEqual({ title: `已有${kind}标题`, source: { kind: 'user' } });
      expect(f.runtime.automaticTitleRequests).toBe(0);
      projectPromptRequest(f, agent, request);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      await gate.started.promise;
    } finally {
      f.sessionController.acceptPrompt();
      gate.release.resolve({ frames: [] });
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 15_000);

  it('fails a new Native task before session creation when session title controls are unavailable', async () => {
    const f = await fixture({ allowArchiveExcerpts: false });
    let availableTitleService = null;
    f.executor.getSessionTitle = () => availableTitleService;
    try {
      const result = await f.executor.start(f.handoff.id);
      expect(result.execution).toMatchObject({ status: 'failed', error: 'native-session-title-controls-unavailable' });
      expect(f.sessionController.createCount).toBe(0);
      expect(f.sessionController.prompts).toHaveLength(0);

      const nextTask = await addTask(f, { name: '延迟标题服务', linkedPath: '02-项目档案/合成项目/延迟标题.md', contents: '合成内容' });
      availableTitleService = f.runtime.sessionTitle;
      const gate = { started: deferred(), release: deferred() };
      f.sessionController.setNextFollowGate(gate);
      const starting = f.executor.start(nextTask.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      expect(f.runtime.sessionTitle.get(agent.session)).toEqual({ title: nextTask.card.title, source: { kind: 'user' } });
      projectPromptRequest(f, agent, request);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      await gate.started.promise;
      f.sessionController.acceptPrompt();
      gate.release.resolve({ frames: [] });
    } finally {
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 15_000);

  it('allows only the unplanned ordinary CEO task to create its task-local workflow plan', async () => {
    const f = await fixture({ allowArchiveExcerpts: false });
    const ceo = f.store.getEnabledAgentProfile(DEFAULT_CEO_AGENT_ID);
    const ceoTask = f.store.createHandoff({ requestId: randomUUID(), goal: '规划一项待授权的合成工作', cardId: f.card.id, agentId: ceo.id });
    const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: ceoTask.id }]);
    await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: ceoTask.id,
      expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
      maxModelRequests: 2, allowArchiveExcerpts: false }]);
    const gate = { started: deferred(), release: deferred() };
    f.sessionController.setNextFollowGate(gate);
    try {
      const starting = f.executor.start(ceoTask.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      await gate.started.promise;
      await f.runtime.request(agent, 1);
      const tool = agent.ctx.tools.get('workbench_manage_goal_workflow', agent);
      const planArgs = { operation: 'plan', handoffId: ceoTask.id, steps: [{ title: '只保存任务计划', acceptance: '目标与验收可阅读。' }] };
      const planned = await f.runtime.agentRegistry.withInitiator(agent, () => tool.execute(planArgs, { agent, name: tool.name }));
      expect(JSON.parse(planned.result)).toMatchObject({ status: 'active', steps: [{ title: '只保存任务计划' }] });
      await expect(f.runtime.agentRegistry.withInitiator(agent, () => tool.execute(planArgs, { agent, name: tool.name })))
        .rejects.toThrow('goal-workflow-operation-not-authorized');
      expect(await f.product.authorizeNativeToolOperation({ handoffId: ceoTask.id, sessionId: request.sessionId,
        requestId: request.requestId, employeeId: f.employee.id, toolName: tool.name, operation: 'plan' })).toBe(false);
    } finally {
      f.sessionController.acceptPrompt();
      gate.release.resolve({ frames: [] });
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 15_000);

  it('keeps a separately pending terminal request unverified and unavailable while the approved Native route completes', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, pendingTerminalRequest: true });
    const permission = f.store.listExecutionPermissionRequests().find((item) => item.handoffId === f.handoff.id);
    expect(permission.status).toBe('recorded_unverified');
    const preflight = await f.product.invokeOwnerAction('getExecutionPlatformPreflight', [{ handoffId: f.handoff.id }]);
    expect(preflight).toMatchObject({ status: 'available', appRoute: { authorization: 'authorized', binding: 'current', readiness: 'ready', isolation: 'application-constrained' },
      additionalActions: { status: 'unsupported', approval: 'needs_approval', isolation: 'required' }, taskScope: { status: 'unsupported' } });
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, f.store, f.executor, f.product);
    const rpcPreflight = await owner.invokeBrowserBridge('getExecutionPlatformPreflight', [{ handoffId: f.handoff.id }]);
    expect(JSON.parse(JSON.stringify(rpcPreflight))).toMatchObject({
      appRoute: { authorization: 'authorized', readiness: 'ready' },
      additionalActions: { approval: 'needs_approval', isolation: 'required' },
    });
    const { jsonResult, productActionInput } = remoteProductActionCodecs();
    const inputCodec = productActionInput();
    const resultCodec = jsonResult('ProductActionResult').create();
    const parsedInput = inputCodec.parse({ method: 'getExecutionPlatformPreflight', args: [{ handoffId: f.handoff.id }] });
    expect(() => inputCodec.parse({ ...parsedInput, approved: true })).toThrow();
    await expect(owner.invokeProductAction({ method: 'getExecutionPlatformPreflight', args: [{ handoffId: f.handoff.id, risk: 'low', approved: true, isolationRequired: false }] }))
      .rejects.toThrow('invalid-execution-platform-preflight');
    const ownerEnvelope = await owner.invokeProductAction(parsedInput);
    const resultRoundTrip = resultCodec.parse(JSON.parse(JSON.stringify(ownerEnvelope)));
    expect(resultRoundTrip.value).toMatchObject({ status: 'available',
      appRoute: { authorization: 'authorized', binding: 'current', readiness: 'ready', isolation: 'application-constrained' },
      additionalActions: { status: 'unsupported', approval: 'needs_approval', isolation: 'required' } });
    const gate = { started: deferred(), release: deferred() };
    f.sessionController.setFirstFollowGate(gate);
    try {
      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      await gate.started.promise;

      expect(f.executor.allowsGovernanceToolExecution({ agent, name: 'workbench_task_memory' })).toBe(true);
      let shellCalls = 0;
      const shellExec = { agent, name: 'terminal', execute: () => { shellCalls++; } };
      expect(f.runtime.guards.map((guard) => guard(shellExec)).some((result) => result !== undefined)).toBe(true);
      if (f.runtime.guards.every((guard) => guard(shellExec) === undefined)) shellExec.execute();
      const spoofedAgent = { id: agent.id, session: agent.session };
      const spoofedToolExec = { agent: spoofedAgent, name: 'workbench_task_memory', execute: () => { shellCalls++; } };
      expect(f.runtime.guards.map((guard) => guard(spoofedToolExec)).some((result) => result !== undefined)).toBe(true);
      if (f.runtime.guards.every((guard) => guard(spoofedToolExec) === undefined)) spoofedToolExec.execute();
      expect(shellCalls).toBe(0);

      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic Native result'; })());
      gate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '仅完成获批 Native 分析', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 30 && f.store.getHandoff(f.handoff.id).execution.status !== 'completed'; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'completed',
        result: { summary: '仅完成获批 Native 分析', metrics: [] } });
      expect(f.store.listExecutionPermissionRequests().find((item) => item.id === permission.id)).toMatchObject({ status: 'recorded_unverified' });
      expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ status: 'active' });
      f.store.db.prepare(`INSERT INTO workbench_agent_model_selections(agent_id,provider_id,model_id,updated_at)
        VALUES(?,?,?,?)`).run(f.handoff.agentId, 'changed-provider', 'changed-model', new Date().toISOString());
      const changedPreflight = await f.product.invokeOwnerAction('getExecutionPlatformPreflight', [{ handoffId: f.handoff.id }]);
      expect(changedPreflight.appRoute).toMatchObject({ authorization: 'changed', readiness: 'not-applicable', binding: 'changed' });
      expect(() => f.store.assertExecutionIsolation({ handoffId: f.handoff.id, phase: 'queue' }))
        .toThrow('native-text-authorization-unverified');
      f.store.db.prepare('DELETE FROM workbench_agent_model_selections WHERE agent_id=?').run(f.handoff.agentId);
      const changedSnapshot = { ...f.store.getHandoff(f.handoff.id).snapshot, preflightMutation: 'changed' };
      f.store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(JSON.stringify(changedSnapshot), f.handoff.id);
      const changedSnapshotPreflight = await f.product.invokeOwnerAction('getExecutionPlatformPreflight', [{ handoffId: f.handoff.id }]);
      expect(changedSnapshotPreflight.appRoute).toMatchObject({ authorization: 'changed', readiness: 'not-applicable', binding: 'changed' });
      expect(() => f.store.assertExecutionIsolation({ handoffId: f.handoff.id, phase: 'queue' }))
        .toThrow('native-text-authorization-unverified');
    } finally {
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('rejects an expired Native grant with separately pending actions', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, pendingTerminalRequest: true });
    try {
      const permission = f.store.listExecutionPermissionRequests().find((item) => item.handoffId === f.handoff.id);
      const authorization = f.store.getNativeTextAuthorization(f.handoff.id);
      f.store.db.prepare('UPDATE workbench_native_text_authorizations SET expires_at=? WHERE authorization_id=?')
        .run(Date.now() - 1, authorization.authorizationId);

      expect(permission).toMatchObject({ status: 'recorded_unverified' });
      const preflight = await f.product.invokeOwnerAction('getExecutionPlatformPreflight', [{ handoffId: f.handoff.id }]);
      expect(preflight.appRoute).toMatchObject({ authorization: 'expired', readiness: 'not-applicable' });
      expect(() => f.store.assertExecutionIsolation({ handoffId: f.handoff.id, phase: 'queue' }))
        .toThrow('native-text-authorization-unverified');
      expect(f.store.listExecutionPermissionRequests().find((item) => item.id === permission.id))
        .toMatchObject({ status: 'recorded_unverified' });
    } finally {
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('marks the Native app route stale when the current DSH default model route changes', async () => {
    const f = await fixture({ allowArchiveExcerpts: false });
    try {
      const before = await f.product.invokeOwnerAction('getExecutionPlatformPreflight', [{ handoffId: f.handoff.id }]);
      expect(before.appRoute).toMatchObject({ authorization: 'authorized', binding: 'current' });
      f.setModelCatalogOverride(() => Promise.resolve({ default: { provider: 'changed-provider', model: 'changed-model' },
        groups: [{ id: 'changed-provider', name: 'changed-provider', models: [{ id: 'changed-model', name: 'changed-model' }] }] }));
      const after = await f.product.invokeOwnerAction('getExecutionPlatformPreflight', [{ handoffId: f.handoff.id }]);
      expect(after.appRoute).toMatchObject({ authorization: 'changed', binding: 'changed', readiness: 'not-applicable' });
    } finally {
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it.each(['unknown', 'already-completed', 'continue', 'continue-renewed'])('preserves workflow stage recovery and mother authorization, prior=%s', async (prior) => {
    const f = await fixture({ allowArchiveExcerpts: false });
    const continues = prior.startsWith('continue');
    const stageGate = { started: deferred(), release: deferred() };
    const reviewerGate = { started: deferred(), release: deferred() };
    const result = { summary: 'synthetic recovered workflow stage', metrics: [] };
    try {
      const reviewer = await f.store.createAgent({ name: '合成恢复审查者', projectName: '合成项目', description: '独立审查' });
      const step = f.product.goalWorkflow.update({ handoffId: f.handoff.id, action: 'plan', acceptanceMode: 'itemized',
        steps: [{ title: '合成结果恢复阶段', acceptance: '结果与原请求可核对' }] }).steps[0];
      const assigned = { assigneeAgentIds: { [step.id]: f.employee.id }, reviewerAgentIds: { [step.id]: reviewer.id } };
      const preview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      f.sessionController.setNextFollowGate(stageGate);
      const issuing = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000,
        maxModelRequests: prior === 'continue-renewed' ? 1 : 3, maxDispatches: 2 }]);
      const original = await waitForPrompt(f, issuing);
      projectPromptRequest(f, original.agent, original.request);
      f.sessionController.acceptPrompt(original.request.sessionId);
      await issuing;
      await stageGate.started.promise;
      const childId = f.product.goalWorkflow.get(f.handoff.id).steps[0].childHandoffId;
      const route = await f.runtime.request(original.agent, 1);
      await f.runtime.stream(original.agent, route, () => (async function* () { yield 'synthetic workflow stage'; })());
      const completionEvents = [
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: continues ? 'synthetic unfinished stage' : JSON.stringify({ version: 1, ...result }) }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: continues ? 'aborted' : 'completed' } } },
      ];
      f.sessionController.appendEvents(original.request.sessionId, completionEvents);
      if (prior !== 'already-completed') {
        f.store.failHandoffExecution(childId, 'synthetic interrupted observation', 'interrupted');
        await f.product.goalWorkflowContinuation.onTerminal(childId);
      } else {
        f.sessionController.setNextFollowGate(reviewerGate);
        stageGate.release.resolve({ frames: completionEvents.map((event, index) => ({ type: 'event', event: { ...event, seq: index + 3 } })) });
        const review = await f.sessionController.waitForPrompt((entry) => entry.request.requestId !== original.request.requestId);
        f.sessionController.acceptPrompt(review.request.sessionId);
        await reviewerGate.started.promise;
      }
      const before = f.product.goalWorkflowContinuation.get(f.handoff.id);
      const promptCount = f.sessionController.prompts.length;
      if (continues) {
        const checkpoint = f.product.contextGovernance.get(childId);
        f.product.contextGovernance.saveCheckpoint({ handoffId: childId, expectedVersion: checkpoint?.version ?? 0,
          stage: 'analysis', progress: '合成阶段已持久留存', blockers: [], nextStep: '只完成原阶段剩余内容',
          evidenceRefs: ['synthetic://workflow-stage-recovery'], archiveDisposition: 'no-content-change' });
        if (prior === 'continue-renewed') {
          const renewal = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
          const renewed = await f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
            expectedPreviewDigest: renewal.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 3, maxDispatches: 2 }]);
          expect(renewed).toMatchObject({ status: 'unknown-result', dispatches: 1, modelRequests: 1 });
          expect(renewed.grantId).not.toBe(before.grantId);
          expect(f.sessionController.prompts).toHaveLength(promptCount);
        }
        const originalNativeId = f.store.getNativeTextAuthorization(childId).authorizationId;
        await f.product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: childId, authorizationId: originalNativeId }]);
        const nativePreview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: childId, forContinuation: true }]);
        const replacement = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: childId, forContinuation: true,
          expectedPreviewDigest: nativePreview.previewDigestWithoutArchive,
          expectedGoalWorkflowRecoveryDigest: nativePreview.goalWorkflowRecoveryDigest,
          expiresAt: Date.now() + 50_000, maxModelRequests: 2, allowArchiveExcerpts: false }]);
        const reviewed = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: childId }]);
        const approved = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: childId,
          expectedEvidence: buildTaskContinuationEvidence(reviewed.review), confirmOriginalResultReviewed: true }]);
        expect(approved.status, approved.blockedReason).toBe('approved');
        f.sessionController.setNextFollowGate(reviewerGate);
        const continuing = f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
        const resumed = await waitForMatchingPrompt(f, continuing, (entry) => entry.request.requestId !== original.request.requestId);
        f.sessionController.acceptPrompt(resumed.request.sessionId);
        expect((await continuing).status).toBe('started');
        expect(f.product.goalWorkflowContinuation.get(f.handoff.id)).toMatchObject({ status: 'active', dispatches: 1, modelRequests: 1 });
        const resumedRoute = await f.runtime.request(resumed.agent, 2);
        await f.runtime.stream(resumed.agent, resumedRoute, () => (async function* () { yield 'synthetic resumed stage'; })());
        await f.product.invokeOwnerAction('pauseGoalWorkflowContinuation', [f.handoff.id]);
        reviewerGate.release.resolve({ frames: [
          { type: 'event', event: { seq: 7, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, ...result }) }] } } } },
          { type: 'event', event: { seq: 8, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } } },
        ] });
        for (let attempt = 0; attempt < 50 && f.store.getHandoff(childId).execution.status !== 'completed'; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(f.store.getHandoff(childId).execution).toMatchObject({ status: 'completed', requestId: resumed.request.requestId });
        expect(f.store.getNativeTextAuthorization(childId)).toMatchObject({ authorizationId: replacement.authorizationId, modelRequests: 1 });
        expect(f.store.db.prepare('SELECT model_requests FROM workbench_native_text_authorizations WHERE authorization_id=?').get(originalNativeId).model_requests).toBe(1);
        expect(f.product.goalWorkflowContinuation.get(f.handoff.id)).toMatchObject({ status: 'paused', dispatches: 1, modelRequests: 2 });
        expect(f.sessionController.prompts).toHaveLength(2);
        return;
      }
      const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: childId }]);
      expect(inspected).toMatchObject({ status: 'original_result_found', originalResult: { result: { version: 1, ...result } } });
      expect(await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: childId }])).toEqual(inspected);
      const after = f.product.goalWorkflowContinuation.get(f.handoff.id);
      expect(after).toMatchObject({ status: prior === 'unknown' ? 'paused' : before.status, modelRequests: 1,
        dispatches: before.dispatches, grantId: before.grantId });
      if (prior === 'already-completed') {
        expect(after.status).toBe('dispatch-limit-reached');
        expect(f.store.db.prepare('SELECT status,dispatches,model_requests FROM workbench_goal_workflow_continuations WHERE grant_id=?')
          .get(after.grantId)).toMatchObject({ status: 'active', dispatches: 2, model_requests: 1 });
      }
      expect(after.tasks.find((task) => task.handoffId === childId).status).toBe('completed');
      expect(f.product.goalWorkflow.get(f.handoff.id).steps[0].status).toBe('submitted');
      expect(f.sessionController.prompts).toHaveLength(promptCount);
    } finally {
      stageGate.release.resolve({ frames: [] }); reviewerGate.release.resolve({ frames: [] });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('does not issue a stage Native grant when the Owner pauses during route resolution', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    const reviewer = await f.store.createAgent({ name: '竞态合成审查者', projectName: '合成项目', description: '独立审查' });
    const step = f.product.goalWorkflow.update({ handoffId: f.handoff.id, action: 'plan', acceptanceMode: 'itemized', steps: [
      { title: '等待路由阶段', acceptance: '阶段结果可核对' },
    ] }).steps[0];
    const assigned = { assigneeAgentIds: { [step.id]: f.employee.id }, reviewerAgentIds: { [step.id]: reviewer.id } };
    const preview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
    const routeEntered = deferred();
    const releaseRoute = deferred();
    let held = false;
    f.setModelCatalogOverride(async () => {
      const activeGrant = f.store.db.prepare(`SELECT grant_id FROM workbench_goal_workflow_continuations
        WHERE root_handoff_id=? AND status='active'`).get(f.handoff.id);
      const queuedStage = f.store.db.prepare(`SELECT request_id FROM workbench_goal_workflow_continuation_tasks
        WHERE root_handoff_id=? AND status='queued' AND handoff_id IS NOT NULL LIMIT 1`).get(f.handoff.id);
      if (activeGrant && queuedStage && !held) {
        held = true;
        routeEntered.resolve();
        await releaseRoute.promise;
      }
      return { default: { provider, model: defaultModel }, groups: [
        { id: provider, name: provider, models: [{ id: defaultModel, name: defaultModel }] },
        { id: selectedProvider, name: selectedProvider, models: [{ id: selectedModel, name: selectedModel }] },
      ] };
    });
    const issue = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
      expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 3, maxDispatches: 2 }]);
    try {
      await routeEntered.promise;
      await f.product.invokeOwnerAction('pauseGoalWorkflowContinuation', [f.handoff.id]);
      releaseRoute.resolve();
      await expect(issue).rejects.toThrow('goal-workflow-continuation-native-binding-invalid');
      const task = f.store.db.prepare(`SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks
        WHERE root_handoff_id=? AND role='executor'`).get(f.handoff.id);
      expect(task?.handoff_id).toBeTruthy();
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_native_text_authorizations WHERE handoff_id=?')
        .get(task.handoff_id).count).toBe(0);
      expect(f.store.db.prepare(`SELECT COUNT(*) AS count FROM workbench_native_text_authorizations
        WHERE handoff_id=? AND revoked_at IS NULL`).get(task.handoff_id).count).toBe(0);
      expect(f.store.getHandoff(task.handoff_id).execution.status).toBe('pending');
      expect(f.sessionController.createCount).toBe(0);
      expect(f.sessionController.prompts).toHaveLength(0);
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuations WHERE grant_id=?')
        .get(f.store.db.prepare('SELECT grant_id FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?').get(f.handoff.id).grant_id).status).toBe('paused');
    } finally {
      releaseRoute.resolve();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 30_000);

  it.each(['terminal', 'manual'])('completes a parent continuation discovery review and CEO adoption through the real Executor (%s capture)', async (captureMode) => {
    const mark = (value) => console.log('V4_PARENT_CHAIN', value);
    mark('fixture');
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 8 });
    f.store.setExecutionConcurrency(4);
    let manualCaptureReviewHandoffId = null;
    f.executor.onHandoffTerminal = async (handoffId) => {
      if (captureMode === 'manual' && handoffId === manualCaptureReviewHandoffId) {
        await f.product.assignedTaskControl?.captureCompletedHandoff(handoffId);
        await f.product.goalWorkflowContinuation.onTerminal(handoffId);
        return;
      }
      await f.product.onHandoffTerminal(handoffId);
    };
    const manager = await f.store.createAgent({ name: '合成发现主管', projectName: '合成项目', managerId: DEFAULT_CEO_AGENT_ID });
    const reviewer = await f.store.createAgent({ name: '合成发现独立审核人', projectName: '合成项目', managerId: DEFAULT_CEO_AGENT_ID });
    await f.store.updateAgent({ id: f.employee.id, name: f.employee.name, description: f.employee.description, managerId: manager.id });
    const steps = f.product.actions.updateGoalWorkflow({ handoffId: f.handoff.id, action: 'plan', steps: [
      { title: '提交有界发现建议', acceptance: '使用当前允许的任务范围提交结果' },
      { title: '审核后继续既有工作', acceptance: '只在既有授权范围继续' },
    ] }).steps;
    const assigned = { assigneeAgentIds: Object.fromEntries(steps.map((step) => [step.id, f.employee.id])),
      reviewerAgentIds: Object.fromEntries(steps.map((step) => [step.id, reviewer.id])) };
    const preview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
    const fakeCalls = [];
    const allGates = [];
    const gate = () => { const value = { started: deferred(), release: deferred() }; allGates.push(value); return value; };
    const waitForPrompt = async (handoff, followGate) => {
      let current = f.store.getHandoff(handoff.id);
      for (let attempt = 0; attempt < 500 && !current?.execution?.requestId; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10)); current = f.store.getHandoff(handoff.id);
      }
      if (!current?.execution?.requestId) throw new Error(`synthetic task did not start: ${JSON.stringify({ handoffId: handoff.id,
        status: current?.execution?.status, error: current?.execution?.error, terminalErrors: f.terminalErrors })}`);
      const requestId = current.execution.requestId;
      let promptTimeout;
      let entry;
      try {
        entry = await Promise.race([f.sessionController.waitForPrompt((item) => item.request.requestId === requestId),
          new Promise((_, reject) => { promptTimeout = setTimeout(() => reject(new Error(`synthetic prompt not observed: ${JSON.stringify({ handoffId: handoff.id,
            requestId, status: f.store.getHandoff(handoff.id)?.execution?.status, error: f.store.getHandoff(handoff.id)?.execution?.error,
            terminalErrors: f.terminalErrors })}`)), 5000); })]);
      } finally { clearTimeout(promptTimeout); }
      projectPromptRequest(f, entry.agent, entry.request);
      f.sessionController.acceptPrompt(entry.request.sessionId);
      await followGate.started.promise;
      const route = await f.runtime.request(entry.agent, 1);
      return { entry, route, followGate };
    };
    const callTool = async (active, args) => {
      const tool = active.entry.agent.ctx.tools.get('workbench_manage_goal_workflow', active.entry.agent);
      if (!tool) throw new Error('synthetic registered workflow tool missing');
      fakeCalls.push({ sessionId: active.entry.agent.session.id, operation: args.operation });
      return f.runtime.agentRegistry.withInitiator(active.entry.agent,
        () => tool.execute(args, { agent: active.entry.agent, name: tool.name }));
    };
    const finishTask = async (active, handoffId, summary) => {
      await f.runtime.stream(active.entry.agent, active.route, () => (async function* () { yield 'synthetic fake transport response'; })());
      active.followGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary, metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 500 && f.store.getHandoff(handoffId)?.execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(handoffId)?.execution.status).toBe('completed');
    };
    const startManualTask = async (handoff, followGate) => {
      mark(`manual-start-${handoff.id}`);
      f.sessionController.setNextFollowGate(followGate);
      let startError = null;
      const starting = f.executor.start(handoff.id).catch((error) => { startError = error; throw error; });
      mark(`manual-start-called-${handoff.id}`);
      const active = await waitForPrompt(handoff, followGate);
      mark(`manual-prompt-${handoff.id}`);
      if (startError) await starting;
      await starting;
      mark(`manual-ready-${handoff.id}`);
      return active;
    };
    const grantNative = async (handoffId) => {
      const taskPreview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId }]);
      return f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId,
        expectedPreviewDigest: taskPreview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 4, allowArchiveExcerpts: false }]);
    };
    let sourceGate; let sourceReviewGate; let discoveryReviewGate; let secondGate; let secondReviewGate;
    let adoptedWorkerGate; let adoptedReviewGate;
    try {
      mark('issue-source-continuation');
      sourceGate = gate(); f.sessionController.setNextFollowGate(sourceGate);
      let sourceIssueError = null;
      mark('before-source-issue-call');
      const sourceIssue = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 8, maxDispatches: 4 }])
        .catch((error) => { sourceIssueError = error; throw error; });
      mark('after-source-issue-call');
      let sourceRow;
      for (let attempt = 0; attempt < 500 && !sourceRow && !sourceIssueError; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        sourceRow = f.store.db.prepare(`SELECT handoff_id AS handoffId FROM workbench_goal_workflow_continuation_tasks
          WHERE root_handoff_id=? AND step_id=? AND role='executor'`).get(f.handoff.id, steps[0].id);
      }
      if (sourceIssueError) await sourceIssue;
      expect(sourceRow?.handoffId).toBeTruthy();
      mark(`source-row-${Boolean(sourceRow?.handoffId)}`);
      const sourceTask = f.store.getHandoff(sourceRow.handoffId);
      mark('wait-source');
      const source = await waitForPrompt(sourceTask, sourceGate);
      await sourceIssue;
      const proposal = JSON.parse((await callTool(source, { operation: 'submit-topic-proposal', publicTopic: 'synthetic parent-chain topic',
        rationale: 'a concrete bounded suggestion from the running task', limitations: 'source output stays private',
        adoptionAdvice: 'review within this card scope' })).result);
      expect(proposal).toMatchObject({ status: 'submitted_for_review', supervisor: { managerAgentId: manager.id } });
      sourceReviewGate = gate(); f.sessionController.setNextFollowGate(sourceReviewGate);
      mark('finish-source');
      await finishTask(source, sourceTask.id, 'PRIVATE_SENTINEL synthetic source result');
      const sourceStep = f.product.goalWorkflow.get(f.handoff.id).steps[0];
      const sourceReviewTask = f.store.getHandoff(sourceStep.reviewAssignment.handoffId);
      mark('wait-source-review');
      const sourceReview = await waitForPrompt(sourceReviewTask, sourceReviewGate);
      await callTool(sourceReview, { operation: 'review', handoffId: f.handoff.id, stepId: sourceStep.id, decision: 'accept',
        note: 'synthetic original workflow review', attempt: sourceStep.attempt, resultDigest: sourceStep.attempts.at(-1).resultDigest });
      await finishTask(sourceReview, sourceReviewTask.id, 'synthetic original review accepted');
      mark('screen');
      expect(f.product.goalWorkflow.get(f.handoff.id).steps[1].status).toBe('planned');
      expect(f.store.db.prepare(`SELECT COUNT(*) AS count FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=? AND step_id=?`)
        .get(f.handoff.id, steps[1].id).count).toBe(0);

      const managerTask = f.store.getHandoff(proposal.supervisor.managerHandoffId);
      mark(`manager-task-${managerTask?.id}`);
      await grantNative(managerTask.id);
      mark('manager-native-granted');
      const managerRun = await startManualTask(managerTask, gate());
      mark('manager-running');
      const managerPacket = JSON.parse((await callTool(managerRun, { operation: 'read-discovery-subject', subjectId: proposal.proposalId })).result);
      expect(managerPacket.packet.proposal.publicTopic).toBe('synthetic parent-chain topic');
      expect(JSON.stringify(managerPacket)).not.toContain('PRIVATE_SENTINEL');
      const screened = JSON.parse((await callTool(managerRun, { operation: 'screen-discovery-subject', subjectId: proposal.proposalId,
        reviewerAgentId: reviewer.id })).result);
      expect(screened.status).toBe('review_assigned');
      await finishTask(managerRun, managerTask.id, 'synthetic manager screening complete');
      mark('independent-review');
      const discoveryReviewTask = f.store.getHandoff(screened.reviewHandoffId);
      manualCaptureReviewHandoffId = discoveryReviewTask.id;
      await grantNative(discoveryReviewTask.id);
      discoveryReviewGate = gate();
      const discoveryReview = await startManualTask(discoveryReviewTask, discoveryReviewGate);
      const assertOriginStaleAfter = async (mutate) => {
        const row = f.store.db.prepare('SELECT workflow_json AS workflowJson FROM workbench_goal_workflows WHERE handoff_id=?').get(f.handoff.id);
        const original = row.workflowJson;
        const altered = JSON.parse(original);
        mutate(altered);
        f.store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?').run(JSON.stringify(altered), f.handoff.id);
        try {
          await expect(callTool(discoveryReview, { operation: 'read-discovery-review-packet' }))
            .rejects.toThrow('agent-discovery-source-origin-changed');
        } finally { f.store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?').run(original, f.handoff.id); }
      };
      await assertOriginStaleAfter((root) => { root.steps[0].attempt += 1; });
      await assertOriginStaleAfter((root) => { root.steps[0].attempts.at(-1).resultDigest = 'f'.repeat(64); });
      const parentSnapshot = f.store.db.prepare('SELECT snapshot_json AS snapshotJson FROM workbench_handoffs WHERE id=?').get(f.handoff.id).snapshotJson;
      const changedParentSnapshot = { ...JSON.parse(parentSnapshot), syntheticOriginProbe: true };
      f.store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(JSON.stringify(changedParentSnapshot), f.handoff.id);
      try {
        await expect(callTool(discoveryReview, { operation: 'read-discovery-review-packet' }))
          .rejects.toThrow('agent-discovery-source-origin-changed');
      } finally { f.store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(parentSnapshot, f.handoff.id); }
      const packet = JSON.parse((await callTool(discoveryReview, { operation: 'read-discovery-review-packet' })).result);
      expect(packet.packet.proposal.publicTopic).toBe('synthetic parent-chain topic');
      expect(JSON.stringify(packet)).not.toContain('PRIVATE_SENTINEL');
      const discoveryReviewNote = 'synthetic independent review accepted exact packet';
      secondGate = gate(); f.sessionController.setNextFollowGate(secondGate);
      await finishTask(discoveryReview, discoveryReviewTask.id, JSON.stringify({ subjectId: proposal.proposalId,
        packetDigest: screened.packetDigest, decision: 'accept', note: discoveryReviewNote }));
      mark('wait-next-step');
      let subjectStatus;
      for (let attempt = 0; attempt < 500 && captureMode === 'terminal'; attempt += 1) {
        subjectStatus = f.store.db.prepare('SELECT status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(proposal.proposalId).status;
        if (subjectStatus === 'accepted') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (captureMode === 'manual') {
        subjectStatus = f.store.db.prepare('SELECT status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(proposal.proposalId).status;
        expect(subjectStatus).toBe('review_assigned');
      } else expect(subjectStatus, JSON.stringify(f.terminalErrors)).toBe('accepted');
      const secondRequest = goalWorkflowRequestIdFor(f.handoff.id, steps[1].id, 1);
      if (captureMode === 'manual') {
        expect(f.product.goalWorkflow.get(f.handoff.id).steps[1].status).toBe('planned');
        expect(f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(secondRequest)).toBeUndefined();
        for (let attempt = 0; attempt < 500 && f.executor.operations.size > 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
        expect(f.executor.operations.size).toBe(0);
      }
      const capturePromise = captureMode === 'manual'
        ? f.product.invokeOwnerAction('captureCompletedAgentDiscoveryReview', [{ subjectId: proposal.proposalId }]) : null;
      let secondRow;
      for (let attempt = 0; attempt < 500 && !(secondRow = f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(secondRequest))?.handoff_id; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const secondTask = f.store.getHandoff(secondRow?.handoff_id);
      const second = await waitForPrompt(secondTask, secondGate);
      expect(['starting', 'running']).toContain(f.store.getHandoff(secondTask.id)?.execution.status);
      if (capturePromise) {
        const recoveredCapture = await capturePromise;
        const expectedCeoHandoffId = f.store.db.prepare('SELECT handoff_id FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=?')
          .get(proposal.proposalId).handoff_id;
        expect(recoveredCapture).toMatchObject({ status: 'accepted', subjectId: proposal.proposalId,
          ceoHandoffId: expectedCeoHandoffId, sourceWorkflowRootHandoffId: f.handoff.id });
      }
      const secondWorkflowStep = f.product.goalWorkflow.get(f.handoff.id).steps[1];
      secondReviewGate = gate(); f.sessionController.setNextFollowGate(secondReviewGate);
      await finishTask(second, secondTask.id, 'synthetic next authorized task result');
      const secondReviewTask = f.store.getHandoff(f.product.goalWorkflow.get(f.handoff.id).steps[1].reviewAssignment.handoffId);
      const secondReview = await waitForPrompt(secondReviewTask, secondReviewGate);
      const secondResult = JSON.parse((await callTool(secondReview, { operation: 'read', handoffId: f.handoff.id })).result);
      expect(JSON.stringify(secondResult)).toContain('synthetic next authorized task result');
      expect(JSON.stringify(secondResult)).not.toContain('PRIVATE_SENTINEL');
      await callTool(secondReview, { operation: 'review', handoffId: f.handoff.id, stepId: secondWorkflowStep.id, decision: 'accept',
        note: 'synthetic second step reviewed', attempt: secondWorkflowStep.attempt,
        resultDigest: secondWorkflowStep.attempts.at(-1).resultDigest });
      await finishTask(secondReview, secondReviewTask.id, 'synthetic second review accepted');
      mark('ceo-inbox');
      expect(f.product.actions.getGoalWorkflowContinuation(f.handoff.id).status).toBe('complete');

      const ceoTaskId = f.store.db.prepare('SELECT handoff_id FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=?').get(proposal.proposalId).handoff_id;
      const ceoTask = f.store.getHandoff(ceoTaskId);
      expect(ceoTask).toMatchObject({ execution: { status: 'pending' }, cardId: f.card.id, agentId: DEFAULT_CEO_AGENT_ID });
      const ceoStep = f.product.goalWorkflow.update({ handoffId: ceoTask.id, action: 'plan', steps: [
        { title: '落实已审核建议', acceptance: '按窄范围读取并完成建议' },
      ] }).steps[0];
      const ceoAssignments = { assigneeAgentIds: { [ceoStep.id]: f.employee.id }, reviewerAgentIds: { [ceoStep.id]: reviewer.id } };
      const ceoPreview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: ceoTask.id, ...ceoAssignments }]);
      mark(`ceo-preview-${JSON.stringify({ defer: ceoPreview.deferDiscoveryUntilClaim, status: ceoPreview.status })}`);
      const ceoIssued = await f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: ceoTask.id, ...ceoAssignments,
        expectedPreviewDigest: ceoPreview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 6, maxDispatches: 2 }]);
      mark(`ceo-issued-${JSON.stringify({ defer: ceoIssued.policy?.deferDiscoveryUntilClaim, status: ceoIssued.status,
        step: ceoIssued.steps?.[0]?.status })}`);
      await grantNative(ceoTask.id);
      const ceoRun = await startManualTask(ceoTask, gate());
      mark(`ceo-live-step-${JSON.stringify(f.product.goalWorkflow.get(ceoTask.id)?.steps?.[0])}`);
      const ceoPacket = JSON.parse((await callTool(ceoRun, { operation: 'read-discovery-subject', subjectId: proposal.proposalId })).result);
      expect(ceoPacket.packet.proposal.publicTopic).toBe('synthetic parent-chain topic');
      expect(JSON.stringify(ceoPacket)).not.toContain('PRIVATE_SENTINEL');
      const adopted = JSON.parse((await callTool(ceoRun, { operation: 'adopt-discovery-subject', subjectId: proposal.proposalId,
        adoptionStepId: ceoStep.id, agentId: f.employee.id })).result);
      adoptedWorkerGate = gate(); f.sessionController.setNextFollowGate(adoptedWorkerGate);
      const adoptedTaskId = f.store.db.prepare('SELECT adoption_handoff_id FROM workbench_agent_discovery_review_subjects WHERE subject_id=?')
        .get(proposal.proposalId).adoption_handoff_id;
      const adoptedTask = f.store.getHandoff(adoptedTaskId);
      const activating = callTool(ceoRun, { operation: 'activate-discovery-adoption', subjectId: proposal.proposalId })
        .then((result) => JSON.parse(result.result));
      const adoptedWorker = await waitForPrompt(adoptedTask, adoptedWorkerGate);
      const activated = await activating;
      expect(adopted.status).toBe('adopted_pending'); expect(activated.status).toBe('started');
      expect(activated.adoptionHandoffId).toBe(adoptedTask.id);
      mark('adopted-worker');
      const adoptedSubjects = JSON.parse((await callTool(adoptedWorker, { operation: 'read-discovery-subject' })).result);
      expect(adoptedSubjects.items).toHaveLength(1);
      expect(adoptedSubjects.items[0].subjectId).toBe(proposal.proposalId);
      const adoptedPacket = JSON.parse((await callTool(adoptedWorker, { operation: 'read-discovery-subject',
        subjectId: adoptedSubjects.items[0].subjectId })).result);
      expect(adoptedPacket.packet.proposal.publicTopic).toBe(ceoPacket.packet.proposal.publicTopic);
      expect(JSON.stringify(adoptedPacket)).not.toContain('PRIVATE_SENTINEL');
      adoptedReviewGate = gate(); f.sessionController.setNextFollowGate(adoptedReviewGate);
      await finishTask(adoptedWorker, adoptedTask.id, `synthetic implementation: ${adoptedPacket.packet.proposal.publicTopic}`);
      const adoptedReviewTaskId = f.store.db.prepare(`SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks
        WHERE root_handoff_id=? AND role='reviewer'`).get(ceoTask.id).handoff_id;
      const adoptedReviewTask = f.store.getHandoff(adoptedReviewTaskId);
      const adoptedReview = await waitForPrompt(adoptedReviewTask, adoptedReviewGate);
      const adoptedStep = f.product.goalWorkflow.get(ceoTask.id).steps[0];
      const adoptedWorkOutput = JSON.parse((await callTool(adoptedReview, { operation: 'read', handoffId: ceoTask.id })).result);
      expect(JSON.stringify(adoptedWorkOutput)).toContain('synthetic implementation: synthetic parent-chain topic');
      await callTool(adoptedReview, { operation: 'review', handoffId: ceoTask.id, stepId: ceoStep.id, decision: 'accept',
        note: 'synthetic post-adoption review', attempt: adoptedStep.attempt, resultDigest: adoptedStep.attempts.at(-1).resultDigest });
      await finishTask(adoptedReview, adoptedReviewTaskId, 'synthetic adopted result reviewed');
      await finishTask(ceoRun, ceoTask.id, 'synthetic CEO task completed');
      mark('done');
      expect(f.product.actions.getGoalWorkflowContinuation(ceoTask.id).status).toBe('complete');
      expect(f.store.getHandoff(sourceTask.id).execution.result.summary).toContain('PRIVATE_SENTINEL');
      expect(fakeCalls.length).toBeGreaterThanOrEqual(8);
      expect(f.terminalErrors).toEqual([]);
    } finally {
      f.sessionController.acceptPrompt();
      for (const followGate of allGates) followGate.release.resolve({ frames: [] });
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 60_000);
  it.each(['accept', 'rework'])('routes decisions through the change driver after an independent %s review', async (firstReview) => {
    const needsRework = firstReview === 'rework';
    const reworkNote = '第一轮须补交合成验收证据';
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 8 });
    f.executor.getGoalWorkflowTaskContext = f.product.getGoalWorkflowTaskContext;
    f.executor.onHandoffTerminal = f.product.onHandoffTerminal;
    const reviewer = await f.store.createAgent({ name: '待决后独立审查者', projectName: '合成项目', description: '独立核对待决后结果' });
    const planned = f.product.goalWorkflow.update({ handoffId: f.handoff.id, action: 'plan', acceptanceMode: 'itemized',
      steps: [{ title: '需Owner决定的合成阶段', acceptance: '结果严格JSON且可核验' },
        ...(!needsRework ? [{ title: '答案后余下的合成阶段', acceptance: '只按已选影响完成并可核验' }] : [])] });
    const [step, remainingStep] = planned.steps;
    const assigned = { assigneeAgentIds: Object.fromEntries(planned.steps.map((item) => [item.id, f.employee.id])),
      reviewerAgentIds: Object.fromEntries(planned.steps.map((item) => [item.id, reviewer.id])) };
    const executorGate = { started: deferred(), release: deferred() };
    const reviewerGate = { started: deferred(), release: deferred() };
    const remainingExecutorGate = { started: deferred(), release: deferred() };
    const remainingReviewerGate = { started: deferred(), release: deferred() };
    f.sessionController.setNextFollowGate(executorGate);
    f.sessionController.setNextFollowGate(reviewerGate);
    f.sessionController.setNextFollowGate(remainingExecutorGate);
    f.sessionController.setNextFollowGate(remainingReviewerGate);
    try {
      const preview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      const issuing = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 8, maxDispatches: preview.maxDispatches }]);
      const requestId = goalWorkflowRequestIdFor(f.handoff.id, step.id, 1);
      let taskHandoffId = null;
      for (let attempt = 0; attempt < 500 && !taskHandoffId; attempt += 1) {
        taskHandoffId = f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId)?.handoff_id ?? null;
        if (!taskHandoffId) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(taskHandoffId).toBeTruthy();
      const executorPrompt = await f.sessionController.waitForPrompt((entry) => entry.request.requestId === f.store.getHandoff(taskHandoffId).execution.requestId);
      projectPromptRequest(f, executorPrompt.agent, executorPrompt.request);
      f.sessionController.acceptPrompt(executorPrompt.request.sessionId);
      await executorGate.started.promise;
      await issuing;
      const firstRoute = await f.runtime.request(executorPrompt.agent, 1);
      let providerCalls = 0;
      await f.runtime.stream(executorPrompt.agent, firstRoute, () => (async function* () { providerCalls += 1; yield 'synthetic tool-call stream'; })());
      const tool = executorPrompt.agent.ctx.tools.get('workbench_manage_goal_workflow', executorPrompt.agent);
      const externalWait = await f.runtime.agentRegistry.withInitiator(executorPrompt.agent, () => tool.execute({ operation: 'wait-external',
        handoffId: f.handoff.id, reason: '供应方必须在原合同范围内确认交付日期' }, { agent: executorPrompt.agent, name: tool.name }));
      expect(JSON.parse(externalWait.result)).toMatchObject({ status: 'waiting_external' });
      const row = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE root_handoff_id=?').get(f.handoff.id);
      expect(row.status).toBe('pending_user');
      expect(row.wait_kind).toBe('external');
      expect(row.source_model_request_baseline).toBe(1);
      const repeatedQuestion = await f.runtime.agentRegistry.withInitiator(executorPrompt.agent, () => tool.execute({ operation: 'wait-external',
        handoffId: f.handoff.id, reason: '供应方必须在原合同范围内确认交付日期' }, { agent: executorPrompt.agent, name: tool.name }));
      expect(JSON.parse(repeatedQuestion.result)).toMatchObject({ decisionId: row.decision_id, status: 'waiting_external' });
      expect(f.store.db.prepare('SELECT version FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(row.decision_id).version)
        .toBe(row.version);
      expect(f.store.db.prepare('SELECT source_model_request_baseline FROM workbench_goal_workflow_decisions WHERE decision_id=?')
        .get(row.decision_id).source_model_request_baseline).toBe(1);
      await expect(f.runtime.agentRegistry.withInitiator(executorPrompt.agent, () => tool.execute({ operation: 'suggest',
        handoffId: f.handoff.id, question: '不得在待决后派发其他工作' }, { agent: executorPrompt.agent, name: tool.name })))
        .rejects.toThrow('goal-workflow-operation-not-authorized');
      expect(f.product.invokeOwnerAction('getGoalWorkflowContinuation', [f.handoff.id]).decisions[0]).toMatchObject({
        waitState: 'waiting-finalization', answerReady: false,
      });
      await expect(f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: row.decision_id,
        expectedVersion: row.version + 1, optionId: 'satisfied' }])).rejects.toThrow('goal-workflow-decision-stale');
      await expect(f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: row.decision_id,
        expectedVersion: row.version, optionId: 'satisfied' }])).rejects.toThrow('goal-workflow-decision-not-ready');
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(row.decision_id).status)
        .toBe('pending_user');

      projectPromptRequest(f, executorPrompt.agent, executorPrompt.request, 1);
      const route = await f.runtime.request(executorPrompt.agent, 1);
      await f.runtime.stream(executorPrompt.agent, route, () => (async function* () { providerCalls += 1; yield 'synthetic strict-result completion stream'; })());
      expect(providerCalls).toBe(2);
      const finalResult = { version: 1, summary: 'Agent已询问Owner后完成的合成结果', metrics: [] };
      executorGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify(finalResult) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 100 && f.store.getHandoff(taskHandoffId).execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(taskHandoffId).execution).toMatchObject({ status: 'completed', result: finalResult });
      expect(f.product.invokeOwnerAction('getGoalWorkflowContinuation', [f.handoff.id])).toMatchObject({ status: 'paused', reason: 'awaiting-user-decision' });
      expect(f.sessionController.prompts).toHaveLength(1);
      const settledDecision = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(row.decision_id);
      const waitingDecision = f.product.invokeOwnerAction('getGoalWorkflowContinuation', [f.handoff.id]).decisions[0];
      expect(waitingDecision).toMatchObject({ workflowState: 'waiting_external', waitState: 'waiting-external', answerReady: true,
        resultSummary: finalResult.summary, completedSteps: [], remainingSteps: planned.steps.map((item) => ({ stepId: item.id })) });
      const modelRequestsAtWait = f.store.getNativeTextAuthorization(taskHandoffId).modelRequests;
      const streamObservationsAtWait = f.scheduler.diagnostics().observations.length;
      expect(await f.product.goalWorkflowChangeDriver.notify(taskHandoffId)).toMatchObject({ status: 'completed' });
      expect(await f.product.goalWorkflowChangeDriver.flush()).toMatchObject({ processed: 0 });
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.store.getNativeTextAuthorization(taskHandoffId).modelRequests).toBe(modelRequestsAtWait);
      expect(f.scheduler.diagnostics().observations).toHaveLength(streamObservationsAtWait);
      const reopenedStore = new WorkbenchStore(f.stateDir);
      try {
        const reopenedContinuation = createGoalWorkflowContinuation({ store: reopenedStore, workflow: createGoalWorkflowService(reopenedStore),
          resolveRoute: async () => ({ provider, model: defaultModel, modelSelection: { source: 'dsh-default', selection: null } }),
          issueNativeAuthorization: async () => { throw new Error('waiting-reopen-must-not-issue'); },
          startHandoff: async () => { throw new Error('waiting-reopen-must-not-start'); } });
        expect(reopenedContinuation.get(f.handoff.id)).toMatchObject({ status: 'paused', reason: 'awaiting-user-decision',
          decisions: [expect.objectContaining({ status: 'pending_user', waitKind: 'external', workflowState: 'waiting_external', answerReady: true })] });
      } finally { reopenedStore.close(); }
      f.store.db.prepare('UPDATE workbench_goal_workflow_continuations SET expires_at=? WHERE grant_id=?')
        .run(Date.now() - 1, row.grant_id);
      const oldAuthorizationId = f.store.db.prepare('SELECT authorization_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?')
        .get(taskHandoffId).authorization_id;
      f.store.db.prepare('UPDATE workbench_native_text_authorizations SET expires_at=? WHERE authorization_id=?')
        .run(Date.now() - 1, oldAuthorizationId);
      const renewalPreview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      expect(renewalPreview.carriedDecisions).toMatchObject([{ decisionId: row.decision_id, status: 'pending_user',
        version: row.version + 1, sourceGrantId: row.grant_id }]);
      const renewal = await f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: renewalPreview.previewDigest, expiresAt: Date.now() + 60_000,
        maxModelRequests: 8, maxDispatches: renewalPreview.maxDispatches }]);
      const renewedDecision = renewal.decisions.find((item) => item.decisionId === row.decision_id);
      expect(renewedDecision).toMatchObject({ status: 'pending_user', waitKind: 'external', version: row.version + 1, answerReady: true });
      expect(renewal).toMatchObject({ status: 'paused', reason: 'awaiting-user-decision', dispatches: 1 });
      await expect(f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: row.decision_id,
        expectedVersion: row.version, optionId: 'satisfied' }])).rejects.toThrow('goal-workflow-decision-stale');
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=?')
        .get(f.handoff.id).count).toBe(1);
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_goal_workflow_continuation_events WHERE event_type=?')
        .get('task-terminal-completed').count).toBe(1);
      expect(f.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
      expect(f.store.executionSlotCounts()).toMatchObject({ activeCount: 0 });
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_goal_workflow_continuation_events WHERE event_type=?')
        .get('task-terminal-completed').count).toBe(1);
      expect(settledDecision.source_execution_request_id).toBe(f.store.getHandoff(taskHandoffId).execution.requestId);
      expect(settledDecision.task_request_id).toBe(f.store.db.prepare('SELECT request_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(taskHandoffId).request_id);
      expect(settledDecision.task_request_id).not.toBe(settledDecision.source_execution_request_id);
      const stillWaiting = await f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: row.decision_id,
        expectedVersion: renewedDecision.version, optionId: 'waiting' }]);
      expect(stillWaiting).toMatchObject({ awaitingExternal: true, decision: { status: 'pending_user', waitKind: 'external' },
        continuation: { status: 'paused', reason: 'awaiting-user-decision' } });
      const receiptCount = f.store.db.prepare("SELECT COUNT(*) AS count FROM workbench_goal_workflow_continuation_events WHERE event_type='external-condition-checked'").get().count;
      const repeatedWait = await f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: row.decision_id,
        expectedVersion: renewedDecision.version, optionId: 'waiting' }]);
      expect(repeatedWait).toMatchObject({ awaitingExternal: true, decision: { status: 'pending_user' } });
      expect(repeatedWait.conditionReceipt).toEqual(stillWaiting.conditionReceipt);
      expect(repeatedWait.decision.conditionReceipt).toEqual(stillWaiting.conditionReceipt);
      expect(f.store.db.prepare("SELECT COUNT(*) AS count FROM workbench_goal_workflow_continuation_events WHERE event_type='external-condition-checked'").get().count)
        .toBe(receiptCount);
      expect(f.sessionController.prompts).toHaveLength(1);
      const answering = f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: row.decision_id,
        expectedVersion: renewedDecision.version, optionId: 'satisfied' }]);
      let reviewerPrompt = null;
      for (let attempt = 0; attempt < 200 && !reviewerPrompt; attempt += 1) {
        reviewerPrompt = f.sessionController.prompts.map((request) => ({ request, agent: f.runtime.agentRegistry.get(request.sessionId) }))
          .find((entry) => entry.request.requestId !== executorPrompt.request.requestId) ?? null;
        if (!reviewerPrompt) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(reviewerPrompt).toBeTruthy();
      f.sessionController.acceptPrompt(reviewerPrompt.request.sessionId);
      const answerResult = await answering;
      expect(answerResult.continuationError).toBeUndefined();
      const reviewerPromptText = reviewerPrompt.request.content.map((item) => item.text ?? '').join('\n');
      expect(reviewerPromptText).toContain('已核实，条件满足');
      expect(reviewerPromptText).toContain('仅按原计划与原授权继续');
      await reviewerGate.started.promise;
      const reviewerTool = reviewerPrompt.agent.ctx.tools.get('workbench_manage_goal_workflow', reviewerPrompt.agent);
      projectPromptRequest(f, reviewerPrompt.agent, reviewerPrompt.request);
      const reviewerRoute = await f.runtime.request(reviewerPrompt.agent, 1);
      await f.runtime.stream(reviewerPrompt.agent, reviewerRoute, () => (async function* () { yield 'synthetic independent review'; })());
      const submitted = f.product.goalWorkflow.get(f.handoff.id).steps[0];
      await f.runtime.agentRegistry.withInitiator(reviewerPrompt.agent, () => reviewerTool.execute({ operation: 'review',
        handoffId: f.handoff.id, stepId: step.id, decision: firstReview, note: needsRework ? reworkNote : '待决答复后独立复核通过', attempt: submitted.attempt,
        resultDigest: submitted.attempts.at(-1).resultDigest,
        checks: submitted.acceptanceItems.map((item) => ({ itemId: item.id, status: needsRework ? 'rework' : 'passed', evidence: '合成复核证据' })) },
      { agent: reviewerPrompt.agent, name: reviewerTool.name }));
      await f.product.invokeOwnerAction('pauseGoalWorkflowContinuation', [f.handoff.id]);
      reviewerGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '独立复核完成', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 100 && f.product.goalWorkflow.get(f.handoff.id).steps[0].status !== (needsRework ? 'rework' : 'accepted'); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.product.goalWorkflow.get(f.handoff.id).steps[0].status).toBe(needsRework ? 'rework' : 'accepted');
      const firstReviewerHandoffId = f.product.goalWorkflow.get(f.handoff.id).steps[0].review.reviewTask.handoffId;
      for (let attempt = 0; attempt < 200 && f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(firstReviewerHandoffId)?.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(firstReviewerHandoffId)?.status)
        .toBe('completed');
      expect(f.product.invokeOwnerAction('getGoalWorkflowContinuation', [f.handoff.id])).toMatchObject({ status: 'paused',
        reason: needsRework ? 'independent-review-did-not-accept' : 'owner-paused' });
      const answeredRenewalPreview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      if (needsRework) {
        expect(answeredRenewalPreview).toMatchObject({ carriedDecisions: [], usedDispatches: 2, maxDispatches: 4,
          reworkBindings: [{ stepId: step.id, sourceAttempt: 1, sourceChildHandoffId: taskHandoffId }] });
        const readDecision = () => f.store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(row.decision_id);
        const readEventCount = () => f.store.db.prepare("SELECT COUNT(*) AS count FROM workbench_goal_workflow_continuation_events WHERE event_type='decision-answered' AND root_handoff_id=?")
          .get(f.handoff.id).count;
        const receipt = readDecision();
        const eventCount = readEventCount();
        expect(receipt).toMatchObject({ status: 'answered', attempt: 1 });
        expect(eventCount).toBe(1);

        const previewRework = () => f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
        const setDecision = f.store.db.prepare('UPDATE workbench_goal_workflow_decisions SET status=?,answer_json=?,result_digest=? WHERE decision_id=?');
        try {
          const answer = JSON.parse(receipt.answer_json);
          setDecision.run('answered', JSON.stringify({ ...answer, effect: 'stay_paused' }), receipt.result_digest, receipt.decision_id);
          await expect(previewRework()).rejects.toThrow('goal-workflow-decision-renewal-binding-stale');
          setDecision.run('pending_user', null, receipt.result_digest, receipt.decision_id);
          await expect(previewRework()).rejects.toThrow('goal-workflow-decision-renewal-binding-stale');
          setDecision.run('answered', receipt.answer_json, '0'.repeat(64), receipt.decision_id);
          await expect(previewRework()).rejects.toThrow('goal-workflow-decision-renewal-binding-stale');
        } finally { setDecision.run(receipt.status, receipt.answer_json, receipt.result_digest, receipt.decision_id); }
        const setReviewedResult = f.store.db.prepare('UPDATE workbench_goal_workflow_reviews SET result_digest=? WHERE review_handoff_id=?');
        try {
          setReviewedResult.run('0'.repeat(64), firstReviewerHandoffId);
          await expect(previewRework()).rejects.toThrow('goal-workflow-decision-renewal-binding-stale');
        } finally { setReviewedResult.run(submitted.attempts.at(-1).resultDigest, firstReviewerHandoffId); }
        expect(f.sessionController.prompts).toHaveLength(2);

        const issuingRework = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
          expectedPreviewDigest: answeredRenewalPreview.previewDigest, expiresAt: Date.now() + 60_000,
          maxModelRequests: 8, maxDispatches: answeredRenewalPreview.maxDispatches }]);
        const previousRequests = new Set(f.sessionController.prompts.map((item) => item.requestId));
        const next = await waitForMatchingPrompt(f, issuingRework, (entry) => !previousRequests.has(entry.request.requestId));
        const promptText = next.request.content.map((item) => item.text ?? '').join('\n');
        expect(promptText).toContain(reworkNote);
        expect(promptText).not.toContain('已核实，条件满足');
        projectPromptRequest(f, next.agent, next.request);
        f.sessionController.acceptPrompt(next.request.sessionId);
        await remainingExecutorGate.started.promise;
        const newGrant = await issuingRework;
        const round2 = f.product.goalWorkflow.get(f.handoff.id).steps[0];
        expect(round2).toMatchObject({ status: 'dispatched', attempt: 2,
          attempts: [{ attempt: 1, status: 'rework', childHandoffId: taskHandoffId }, { attempt: 2, status: 'dispatched' }] });
        expect(round2.childHandoffId).not.toBe(taskHandoffId);
        expect(newGrant).toMatchObject({ dispatches: 3, maxDispatches: 4 });
        expect(readDecision()).toEqual(receipt);
        expect(readEventCount()).toBe(eventCount);
        const duplicate = await f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: row.decision_id,
          expectedVersion: renewedDecision.version, optionId: 'satisfied' }]);
        expect(duplicate.alreadyAnswered).toBe(true);
        expect(f.sessionController.prompts).toHaveLength(3);

        const finish = (gate, summary) => gate.release.resolve({ frames: [
          { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
            message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary, metrics: [] }) }] } } } },
          { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
        ] });
        const reworkRoute = await f.runtime.request(next.agent, 1);
        await f.runtime.stream(next.agent, reworkRoute, () => (async function* () { yield 'synthetic rework result'; })());
        finish(remainingExecutorGate, '第二轮已补交合成证据');
        previousRequests.add(next.request.requestId);
        const secondReviewRequest = await vi.waitFor(() => {
          const request = f.sessionController.prompts.find((item) => !previousRequests.has(item.requestId));
          expect(request).toBeDefined();
          return request;
        }, { timeout: 5_000 });
        const secondReviewer = f.sessionController.getAgent(secondReviewRequest.sessionId);
        expect(secondReviewRequest.content.map((item) => item.text ?? '').join('\n')).toContain('第二轮已补交合成证据');
        projectPromptRequest(f, secondReviewer, secondReviewRequest);
        f.sessionController.acceptPrompt(secondReviewRequest.sessionId);
        await remainingReviewerGate.started.promise;
        const secondReviewTool = secondReviewer.ctx.tools.get('workbench_manage_goal_workflow', secondReviewer);
        const secondReviewRoute = await f.runtime.request(secondReviewer, 1);
        await f.runtime.stream(secondReviewer, secondReviewRoute, () => (async function* () { yield 'synthetic second-round independent review'; })());
        const secondSubmission = f.product.goalWorkflow.get(f.handoff.id).steps[0];
        await f.runtime.agentRegistry.withInitiator(secondReviewer, () => secondReviewTool.execute({ operation: 'review',
          handoffId: f.handoff.id, stepId: step.id, decision: 'accept', note: '补交证据已通过独立复核',
          attempt: 2, resultDigest: secondSubmission.attempts.at(-1).resultDigest,
          checks: secondSubmission.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: '第二轮合成证据' })) },
        { agent: secondReviewer, name: secondReviewTool.name }));
        finish(remainingReviewerGate, '第二轮独立复核完成');
        await vi.waitFor(() => expect(f.product.goalWorkflowContinuation.get(f.handoff.id).status).toBe('complete'), { timeout: 5_000 });
        const finalDigest = secondSubmission.attempts.at(-1).resultDigest;
        expect(() => f.product.invokeOwnerAction('recordGoalWorkflowDeliveryAcceptance', [{ handoffId: f.handoff.id, stepId: step.id,
          attempt: 1, resultDigest: submitted.attempts.at(-1).resultDigest }])).toThrow('goal-workflow-delivery-acceptance-binding-changed');
        const final = await f.product.invokeOwnerAction('recordGoalWorkflowDeliveryAcceptance', [{ handoffId: f.handoff.id, stepId: step.id,
          attempt: 2, resultDigest: finalDigest, note: '合成终验确认第二轮' }]);
        expect(final.steps[0]).toMatchObject({ status: 'accepted', attempt: 2,
          attempts: [{ attempt: 1, status: 'rework' },
            { attempt: 2, status: 'accepted', deliveryAcceptance: { resultDigest: finalDigest, note: '合成终验确认第二轮' } }] });
        expect(readDecision()).toEqual(receipt);
        expect(readEventCount()).toBe(eventCount);
        expect(f.sessionController.prompts).toHaveLength(4);
        return;
      }
      expect(answeredRenewalPreview.carriedDecisions).toMatchObject([{ decisionId: row.decision_id, status: 'answered',
        sourceGrantId: row.grant_id, answer: { optionId: 'satisfied' } }]);
      const answeredRenewal = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: answeredRenewalPreview.previewDigest, expiresAt: Date.now() + 60_000,
        maxModelRequests: 8, maxDispatches: answeredRenewalPreview.maxDispatches }]);
      const remainingRequestId = goalWorkflowRequestIdFor(f.handoff.id, remainingStep.id, 1);
      let remainingHandoffId = null;
      for (let attempt = 0; attempt < 500 && !remainingHandoffId; attempt += 1) {
        remainingHandoffId = f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?')
          .get(remainingRequestId)?.handoff_id ?? null;
        if (!remainingHandoffId) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(remainingHandoffId).toBeTruthy();
      let remainingPrompt = null;
      for (let attempt = 0; attempt < 200 && !remainingPrompt; attempt += 1) {
        remainingPrompt = f.sessionController.prompts.map((request) => ({ request, agent: f.runtime.agentRegistry.get(request.sessionId) }))
          .find((entry) => entry.request.requestId === f.store.getHandoff(remainingHandoffId).execution.requestId) ?? null;
        if (!remainingPrompt) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(remainingPrompt).toBeTruthy();
      const remainingPromptText = remainingPrompt.request.content.map((item) => item.text ?? '').join('\n');
      expect(remainingPromptText).toContain('已核实，条件满足');
      expect(remainingPromptText).toContain('仅按原计划与原授权继续');
      projectPromptRequest(f, remainingPrompt.agent, remainingPrompt.request);
      f.sessionController.acceptPrompt(remainingPrompt.request.sessionId);
      await remainingExecutorGate.started.promise;
      await answeredRenewal;
      for (let attempt = 0; attempt < 200 && f.store.db.prepare('SELECT status FROM workbench_goal_workflow_change_queue WHERE handoff_id=?').get(firstReviewerHandoffId)?.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_change_queue WHERE handoff_id=?').get(firstReviewerHandoffId)?.status)
        .toBe('completed');
      const remainingFirstRoute = await f.runtime.request(remainingPrompt.agent, 1);
      await f.runtime.stream(remainingPrompt.agent, remainingFirstRoute, () => (async function* () { yield 'synthetic remaining-step question stream'; })());
      const remainingTool = remainingPrompt.agent.ctx.tools.get('workbench_manage_goal_workflow', remainingPrompt.agent);
      const remainingAsk = await f.runtime.agentRegistry.withInitiator(remainingPrompt.agent, () => remainingTool.execute({ operation: 'ask-owner',
        handoffId: f.handoff.id, question: '后续阶段是否需要扩大范围？',
        options: [{ id: 'continue', label: '按原范围完成', impact: '继续原计划，不增加访问或动作', effect: 'continue' },
          { id: 'pause', label: '保持暂停等待新授权', impact: '原授权不包含扩展范围；需后续单独审批', effect: 'stay_paused' }],
        recommendedOptionId: 'pause' }, { agent: remainingPrompt.agent, name: remainingTool.name }));
      expect(JSON.parse(remainingAsk.result)).toMatchObject({ status: 'pending_user' });
      const remainingDecision = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE root_handoff_id=? AND step_id=?')
        .get(f.handoff.id, remainingStep.id);
      projectPromptRequest(f, remainingPrompt.agent, remainingPrompt.request);
      const remainingRoute = await f.runtime.request(remainingPrompt.agent, 1);
      await f.runtime.stream(remainingPrompt.agent, remainingRoute, () => (async function* () { yield 'synthetic remaining-step completion stream'; })());
      remainingExecutorGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '答案上下文后的余下阶段结果', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 100 && f.store.getHandoff(remainingHandoffId).execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const beforePausedAnswerPrompts = f.sessionController.prompts.length;
      const pausedAnswer = await f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: remainingDecision.decision_id,
        expectedVersion: remainingDecision.version, optionId: 'pause' }]);
      expect(pausedAnswer.decision.answer).toMatchObject({ effect: 'stay_paused', label: '保持暂停等待新授权' });
      expect(pausedAnswer.continuation).toMatchObject({ status: 'paused', reason: 'owner-selected-pause' });
      expect(f.sessionController.prompts).toHaveLength(beforePausedAnswerPrompts);

      const resuming = f.product.invokeOwnerAction('resumeGoalWorkflowContinuation', [f.handoff.id]);
      let remainingReviewerPrompt = null;
      for (let attempt = 0; attempt < 200 && !remainingReviewerPrompt; attempt += 1) {
        remainingReviewerPrompt = f.sessionController.prompts.map((request) => ({ request, agent: f.runtime.agentRegistry.get(request.sessionId) }))
          .find((entry) => entry.request.requestId !== reviewerPrompt.request.requestId
            && entry.request.requestId !== remainingPrompt.request.requestId
            && entry.request.requestId !== executorPrompt.request.requestId) ?? null;
        if (!remainingReviewerPrompt) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(remainingReviewerPrompt).toBeTruthy();
      f.sessionController.acceptPrompt(remainingReviewerPrompt.request.sessionId);
      await resuming;
      const remainingReviewerText = remainingReviewerPrompt.request.content.map((item) => item.text ?? '').join('\n');
      expect(remainingReviewerText).toContain('保持暂停等待新授权');
      expect(remainingReviewerText).toContain('需后续单独审批');
      await remainingReviewerGate.started.promise;
      const remainingReviewerTool = remainingReviewerPrompt.agent.ctx.tools.get('workbench_manage_goal_workflow', remainingReviewerPrompt.agent);
      projectPromptRequest(f, remainingReviewerPrompt.agent, remainingReviewerPrompt.request);
      const remainingReviewerRoute = await f.runtime.request(remainingReviewerPrompt.agent, 1);
      await f.runtime.stream(remainingReviewerPrompt.agent, remainingReviewerRoute, () => (async function* () { yield 'synthetic remaining independent review'; })());
      const remainingSubmitted = f.product.goalWorkflow.get(f.handoff.id).steps[1];
      await f.runtime.agentRegistry.withInitiator(remainingReviewerPrompt.agent, () => remainingReviewerTool.execute({ operation: 'review',
        handoffId: f.handoff.id, stepId: remainingStep.id, decision: 'accept', note: '原授权范围内的余下阶段独立复核通过',
        attempt: remainingSubmitted.attempt, resultDigest: remainingSubmitted.attempts.at(-1).resultDigest,
        checks: remainingSubmitted.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: '合成余下阶段复核证据' })) },
      { agent: remainingReviewerPrompt.agent, name: remainingReviewerTool.name }));
      remainingReviewerGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '余下阶段独立复核完成', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 100 && f.product.goalWorkflow.get(f.handoff.id).steps[1].status !== 'accepted'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.product.goalWorkflow.get(f.handoff.id).steps.every((item) => item.status === 'accepted')).toBe(true);
      const finalReviewerHandoffId = f.store.db.prepare(`SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks
        WHERE root_handoff_id=? AND step_id=? AND role='reviewer'`).get(f.handoff.id, remainingStep.id).handoff_id;
      for (let attempt = 0; attempt < 200 && f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(finalReviewerHandoffId)?.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(finalReviewerHandoffId)?.status)
        .toBe('completed');
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_change_queue WHERE handoff_id=?').get(finalReviewerHandoffId)?.status)
        .toBe('completed');
      expect(f.product.invokeOwnerAction('getGoalWorkflowContinuation', [f.handoff.id]).status).toBe('complete');
      const decisionCount = f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_goal_workflow_decisions WHERE root_handoff_id=?').get(f.handoff.id).count;
      const beforeDuplicate = f.sessionController.prompts.length;
      const duplicate = await f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: row.decision_id,
        expectedVersion: renewedDecision.version, optionId: 'satisfied' }]);
      expect(duplicate.alreadyAnswered).toBe(true);
      expect(f.sessionController.prompts).toHaveLength(beforeDuplicate);
      expect(decisionCount).toBe(2);
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_goal_workflow_change_events WHERE status=?').get('completed').count)
        .toBeGreaterThanOrEqual(4);
    } finally {
      executorGate.release.resolve({ frames: [] }); reviewerGate.release.resolve({ frames: [] });
      remainingExecutorGate.release.resolve({ frames: [] }); remainingReviewerGate.release.resolve({ frames: [] });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 30_000);

  it('prevents a third provider stream after a pending decision and captures the real error terminal without replay', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 8 });
    f.executor.onHandoffTerminal = f.product.onHandoffTerminal;
    const reviewer = await f.store.createAgent({ name: '收尾失败分支审查者', projectName: '合成项目', description: '失败后不得自动派发' });
    const step = f.product.goalWorkflow.update({ handoffId: f.handoff.id, action: 'plan', acceptanceMode: 'itemized',
      steps: [{ title: '待决后超额流阶段', acceptance: '严格结果可核验' }] }).steps[0];
    const assigned = { assigneeAgentIds: { [step.id]: f.employee.id }, reviewerAgentIds: { [step.id]: reviewer.id } };
    const gate = { started: deferred(), release: deferred() };
    const resumedGate = { started: deferred(), release: deferred() };
    const reviewGate = { started: deferred(), release: deferred() };
    f.sessionController.setNextFollowGate(gate);
    try {
      const preview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      const issuing = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 8, maxDispatches: 2 }]);
      const requestId = goalWorkflowRequestIdFor(f.handoff.id, step.id, 1);
      let childId = null;
      for (let attempt = 0; attempt < 500 && !childId; attempt += 1) {
        childId = f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId)?.handoff_id ?? null;
        if (!childId) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const entry = await f.sessionController.waitForPrompt((item) => item.request.requestId === f.store.getHandoff(childId).execution.requestId);
      projectPromptRequest(f, entry.agent, entry.request);
      f.sessionController.acceptPrompt(entry.request.sessionId);
      await gate.started.promise;
      await issuing;
      const route = await f.runtime.request(entry.agent, 1);
      let providerCalls = 0;
      await f.runtime.stream(entry.agent, route, () => (async function* () { providerCalls += 1; yield 'tool-call stream'; })());
      const tool = entry.agent.ctx.tools.get('workbench_manage_goal_workflow', entry.agent);
      await f.runtime.agentRegistry.withInitiator(entry.agent, () => tool.execute({ operation: 'ask-owner', handoffId: f.handoff.id,
        question: '当前授权范围内是否继续？', options: [
          { id: 'continue', label: '继续', impact: '只执行原计划步骤', effect: 'continue' },
          { id: 'pause', label: '暂停', impact: '保持暂停', effect: 'stay_paused' },
        ], recommendedOptionId: 'continue' }, { agent: entry.agent, name: tool.name }));
      projectPromptRequest(f, entry.agent, entry.request, 1);
      const finalizerRoute = await f.runtime.request(entry.agent, 1);
      await f.runtime.stream(entry.agent, finalizerRoute, () => (async function* () { providerCalls += 1; yield 'one bounded finalizer'; })());
      expect(providerCalls).toBe(2);
      await expect(f.runtime.stream(entry.agent, finalizerRoute, () => (async function* () { providerCalls += 1; yield 'blocked provider call'; })()))
        .rejects.toThrow('native-text-model-request-not-authorized');
      expect(providerCalls).toBe(2);
      expect(f.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
      const terminalEvent = { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'bounded finalizer rejected', code: 'UNKNOWN' } } } };
      f.sessionController.appendEvents(entry.request.sessionId, [terminalEvent]);
      gate.release.resolve({ frames: [{ type: 'event', event: { ...terminalEvent, seq: 3 } }] });
      for (let attempt = 0; attempt < 100 && f.store.getHandoff(childId).execution.status !== 'failed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(childId).execution.status).toBe('failed');
      for (let attempt = 0; attempt < 100 && f.store.db.prepare('SELECT status FROM workbench_goal_workflow_change_queue WHERE handoff_id=?').get(childId)?.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.db.prepare('SELECT status,controlled_wait_json FROM workbench_goal_workflow_decisions WHERE root_handoff_id=?')
        .get(f.handoff.id)).toMatchObject({ status: 'pending_user', controlled_wait_json: expect.any(String) });
      expect(f.product.goalWorkflowContinuation.get(f.handoff.id)).toMatchObject({ status: 'controlled-wait', reason: 'goal-workflow-controlled-wait', dispatches: 1, modelRequests: 2 });
      expect(f.product.goalWorkflowContinuation.getChangeState(childId)).toMatchObject({ status: 'failed', executionStatus: 'failed', captureEligible: false });
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(childId).status).toBe('failed');
      expect(f.product.goalWorkflow.get(f.handoff.id).steps[0].status).toBe('dispatched');
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.store.executionSlotCounts()).toMatchObject({ activeCount: 0 });
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_decisions WHERE root_handoff_id=?').get(f.handoff.id).status).toBe('pending_user');
      const failedModelRequests = f.store.getNativeTextAuthorization(childId).modelRequests;
      expect(await f.product.goalWorkflowChangeDriver.notify(childId)).toMatchObject({ status: 'completed' });
      expect(await f.product.goalWorkflowChangeDriver.flush()).toMatchObject({ processed: 0 });
      expect(f.store.getNativeTextAuthorization(childId).modelRequests).toBe(failedModelRequests);
      expect(providerCalls).toBe(2);
      const reopenedStore = new WorkbenchStore(f.stateDir);
      try {
        const reopenedContinuation = createGoalWorkflowContinuation({ store: reopenedStore, workflow: createGoalWorkflowService(reopenedStore),
          resolveRoute: async () => ({ provider, model: defaultModel, modelSelection: { source: 'dsh-default', selection: null } }),
          issueNativeAuthorization: async () => { throw new Error('controlled-wait-reopen-must-not-issue'); },
          startHandoff: async () => { throw new Error('controlled-wait-reopen-must-not-start'); } });
        const reopenedDriver = createGoalWorkflowChangeDriver({ store: reopenedStore,
          readState: (handoffId) => reopenedContinuation.getChangeState(handoffId),
          onChange: (handoffId) => reopenedContinuation.onTerminal(handoffId) });
        expect(await reopenedDriver.notify(childId)).toMatchObject({ status: 'completed' });
        expect(await reopenedDriver.flush()).toMatchObject({ processed: 0 });
        expect(reopenedContinuation.get(f.handoff.id)).toMatchObject({ status: 'controlled-wait', decisions: [
          expect.objectContaining({ status: 'pending_user', waitState: 'controlled-wait', workflowState: 'controlled_wait', answerReady: true })] });
      } finally { reopenedStore.close(); }
      await expect(f.product.invokeOwnerAction('resumeGoalWorkflowContinuation', [f.handoff.id]))
        .rejects.toThrow('goal-workflow-continuation-awaiting-user-decision');
      const checkpoint = f.product.contextGovernance.get(childId);
      f.product.invokeOwnerAction('saveContextCheckpoint', [{ handoffId: childId, expectedVersion: checkpoint.version,
        stage: '受控限额终止，等待Owner核对', progress: '原Native回合收到error终态；没有结构化业务结果，原会话和任务范围保持绑定。',
        blockers: ['本轮未完成；已核验受控收尾流限额终止'],
        nextStep: 'Owner核实原问题并完成此checkpoint的无内容变更确认后，只恢复授权计划余项。',
        evidenceRefs: [`source-session:${f.store.getHandoff(childId).execution.sessionId}`, `source-request:${f.store.getHandoff(childId).execution.requestId}`],
        archiveDisposition: 'no-content-change' }]);
      const decision = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE root_handoff_id=?').get(f.handoff.id);
      const failedRequestId = f.store.getHandoff(childId).execution.requestId;
      const originalControlledWaitJson = decision.controlled_wait_json;
      const forgedWait = JSON.parse(originalControlledWaitJson);
      forgedWait.hostReceipt.receiptDigest = '0'.repeat(64);
      f.store.db.prepare('UPDATE workbench_goal_workflow_decisions SET controlled_wait_json=? WHERE decision_id=?')
        .run(JSON.stringify(forgedWait), decision.decision_id);
      expect(f.product.goalWorkflowContinuation.get(f.handoff.id).decisions[0]).toMatchObject({ answerReady: false, controlledWaitSourceValid: false });
      await expect(f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: decision.decision_id,
        expectedVersion: decision.version, optionId: 'continue' }])).rejects.toThrow('goal-workflow-decision-controlled-wait-source-invalid');
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(decision.decision_id).status)
        .toBe('pending_user');
      expect(await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: childId }]))
        .toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-goal-workflow-controlled-wait-binding-invalid' });
      f.store.db.prepare('UPDATE workbench_goal_workflow_decisions SET controlled_wait_json=? WHERE decision_id=?')
        .run(originalControlledWaitJson, decision.decision_id);
      f.sessionController.setNextFollowGate(resumedGate);
      f.sessionController.setNextFollowGate(reviewGate);
      const sourceAuthorizationId = f.store.getNativeTextAuthorization(childId).authorizationId;
      f.store.db.prepare('UPDATE workbench_native_text_authorizations SET expires_at=? WHERE authorization_id=?')
        .run(Date.now() - 1, sourceAuthorizationId);
      const sourceReview = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: childId }]);
      expect(sourceReview).toMatchObject({ status: 'reviewable', review: { controlledWait: true,
        requestId: failedRequestId, checkpointVersion: expect.any(Number), packetVersion: expect.any(Number), summaryDigest: expect.any(String) } });
      const { checkpoint_json: originalCheckpointJson } = f.store.db.prepare('SELECT checkpoint_json FROM workbench_context_governance WHERE handoff_id=?').get(childId);
      const currentCheckpoint = JSON.parse(originalCheckpointJson);
      const exactTerminal = currentCheckpoint.runtimeSessions.find((item) => item.requestId === failedRequestId);
      expect(exactTerminal.stage).toBe('terminal');
      const replaceCheckpoint = f.store.db.prepare('UPDATE workbench_context_governance SET checkpoint_json=? WHERE handoff_id=?');
      try {
        const legacy = { ...exactTerminal, requestId: undefined };
        for (const bound of [{ ...exactTerminal, stage: 'running' }, { ...exactTerminal, requestId: 'older-request' }]) {
          replaceCheckpoint.run(JSON.stringify({ ...currentCheckpoint, runtimeSessions: [legacy, bound] }), childId);
          expect(await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: childId }]))
            .toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-goal-workflow-controlled-wait-binding-invalid' });
        }
      } finally { replaceCheckpoint.run(originalCheckpointJson, childId); }
      const originalParent = f.product.goalWorkflowContinuation.get(f.handoff.id);
      f.store.db.prepare('UPDATE workbench_goal_workflow_continuations SET expires_at=? WHERE grant_id=?')
        .run(Date.now() - 1, originalParent.grantId);
      const expiredAnswer = await f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: decision.decision_id,
        expectedVersion: decision.version, optionId: 'continue' }]);
      expect(expiredAnswer.continuationError).toBeTruthy();
      expect(expiredAnswer.decision).toMatchObject({ status: 'answered' });
      expect(f.sessionController.prompts).toHaveLength(1);
      const columns = Object.keys(decision);
      const insertHistory = f.store.db.prepare(`INSERT INTO workbench_goal_workflow_decisions
        (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
      const oldGrant = 'synthetic-superseded-history-grant';
      f.store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
        (rowid,grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,max_model_requests,status,created_at,updated_at)
        SELECT (SELECT MIN(rowid) - 1 FROM workbench_goal_workflow_continuations),
          ?,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,max_model_requests,'superseded',created_at,updated_at
        FROM workbench_goal_workflow_continuations WHERE grant_id=?`).run(oldGrant, originalParent.grantId);
      const histories = [
        { ...decision, decision_id: 'synthetic-answered-history', attempt: decision.attempt + 20,
          grant_id: oldGrant, status: 'answered', controlled_wait_json: null },
        { ...decision, decision_id: 'synthetic-stale-history', attempt: decision.attempt + 21, grant_id: oldGrant, status: 'stale' },
      ];
      for (const history of histories) insertHistory.run(...columns.map(column => history[column]));
      const readHandoff = vi.spyOn(f.store, 'getHandoff');
      try {
        const decisions = f.product.goalWorkflowContinuation.listWorkspaceDecisions();
        expect(decisions).toEqual([expect.objectContaining({
          decisionId: decision.decision_id, status: 'answered', controlledWaitSourceValid: true,
        })]);
        expect(readHandoff.mock.calls.filter(([id]) => id === childId)).toHaveLength(1);
        expect(f.product.goalWorkflowContinuation.listWorkspaceDecisions(new Set([childId]))).toEqual([]);
      } finally {
        readHandoff.mockRestore();
        for (const history of histories) f.store.db.prepare('DELETE FROM workbench_goal_workflow_decisions WHERE decision_id=?').run(history.decision_id);
        f.store.db.prepare('DELETE FROM workbench_goal_workflow_continuations WHERE grant_id=?').run(oldGrant);
      }
      expect(f.store.db.prepare('SELECT model_requests AS modelRequests,dispatches FROM workbench_goal_workflow_continuations WHERE grant_id=?')
        .get(originalParent.grantId)).toMatchObject({ modelRequests: originalParent.modelRequests, dispatches: originalParent.dispatches });
      const expiredParentRow = f.store.db.prepare(`SELECT status,reason,expires_at AS expiresAt,updated_at AS updatedAt
        FROM workbench_goal_workflow_continuations WHERE grant_id=?`).get(originalParent.grantId);
      const cancelledParent = await f.product.invokeOwnerAction('cancelGoalWorkflowContinuation', [f.handoff.id]);
      expect(cancelledParent.status).toBe('cancelled');
      const cancelledRetry = await f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: decision.decision_id,
        expectedVersion: decision.version, optionId: 'continue' }]);
      expect(cancelledRetry).toMatchObject({ alreadyAnswered: true });
      expect(cancelledRetry.continuationError).toBeTruthy();
      expect(f.sessionController.prompts).toHaveLength(1);
      f.store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status=?,reason=?,expires_at=?,updated_at=? WHERE grant_id=?`)
        .run(expiredParentRow.status, expiredParentRow.reason, expiredParentRow.expiresAt, expiredParentRow.updatedAt, originalParent.grantId);
      const motherPreview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      expect(motherPreview.carriedDecisions).toMatchObject([{ decisionId: decision.decision_id, status: 'answered', controlledWait: true }]);
      const renewedMother = await f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: motherPreview.previewDigest, expiresAt: Date.now() + 60_000,
        maxModelRequests: 8, maxDispatches: motherPreview.maxDispatches }]);
      expect(renewedMother).toMatchObject({ status: 'controlled-wait', reason: 'goal-workflow-controlled-wait', modelRequests: originalParent.modelRequests,
        dispatches: originalParent.dispatches });
      expect(f.store.db.prepare('SELECT authorization_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?')
        .get(childId).authorization_id).toBe(sourceAuthorizationId);
      const reboundDecision = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE decision_id=?')
        .get(decision.decision_id);
      expect(reboundDecision.version).toBe(decision.version);
      const nativePreview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: childId,
        forContinuation: true }]);
      expect(nativePreview.goalWorkflowRecovery.controlledWait.decisionId).toBe(decision.decision_id);
      const currentParent = f.product.goalWorkflowContinuation.get(f.handoff.id);
      const renewedNative = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: childId,
        forContinuation: true, expectedPreviewDigest: nativePreview.previewDigestWithoutArchive,
        expectedGoalWorkflowRecoveryDigest: nativePreview.goalWorkflowRecoveryDigest,
        expiresAt: Math.min(currentParent.expiresAt - 1, Date.now() + 30_000),
        maxModelRequests: 6, allowArchiveExcerpts: false }]);
      expect(renewedNative.authorizationId).not.toBe(sourceAuthorizationId);
      expect(JSON.parse(f.store.db.prepare('SELECT controlled_wait_json FROM workbench_goal_workflow_decisions WHERE decision_id=?')
        .get(decision.decision_id).controlled_wait_json).hostReceipt.authorizationId).toBe(sourceAuthorizationId);
      const answering = f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: decision.decision_id,
        expectedVersion: reboundDecision.version, optionId: 'continue' }]);
      const resumedPrompt = await waitForMatchingPrompt(f, answering, (entry) => entry.request.requestId !== failedRequestId);
      f.sessionController.acceptPrompt(resumedPrompt.request.sessionId);
      const resumed = await answering;
      expect(resumed.continuationError).toBeUndefined();
      expect(resumed.controlledWaitResumed).toBe(true);
      expect(resumedPrompt.request.requestId).not.toBe(failedRequestId);
      expect(resumedPrompt.request.content.map((part) => part.text ?? '').join('\n')).toContain('用户选择：继续');
      expect(resumedPrompt.request.content.map((part) => part.text ?? '').join('\n')).toContain('只执行原计划步骤');
      await resumedGate.started.promise;
      projectPromptRequest(f, resumedPrompt.agent, resumedPrompt.request, 2);
      const resumedRoute = await f.runtime.request(resumedPrompt.agent, 2);
      await f.runtime.stream(resumedPrompt.agent, resumedRoute, () => (async function* () { providerCalls += 1; yield 'synthetic B07 remaining packet stream'; })());
      const resumedResult = { version: 1, summary: '仅按已核对剩余步骤完成的合成结果', metrics: [] };
      f.sessionController.appendEvents(resumedPrompt.request.sessionId, [
        { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: JSON.stringify(resumedResult) }] } } },
        { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
      ]);
      resumedGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 6, type: 'assistant/message', data: { turn: 2,
          message: { content: [{ type: 'text', text: JSON.stringify(resumedResult) }] } } } },
        { type: 'event', event: { seq: 7, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 200 && f.store.db.prepare("SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?").get(childId)?.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(childId).execution).toMatchObject({ status: 'completed', result: resumedResult });
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(childId).status).toBe('completed');
      expect(f.store.getNativeTextAuthorization(childId)).toMatchObject({ authorizationId: renewedNative.authorizationId, modelRequests: 1 });
      expect(f.store.db.prepare('SELECT model_requests FROM workbench_native_text_authorizations WHERE authorization_id=?')
        .get(sourceAuthorizationId).model_requests).toBe(2);
      expect(f.product.goalWorkflowContinuation.get(f.handoff.id).modelRequests).toBe(3);
      const reviewerHandoffId = f.store.db.prepare("SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=? AND step_id=? AND role='reviewer'")
        .get(f.handoff.id, step.id).handoff_id;
      const reviewerRequestId = f.store.getHandoff(reviewerHandoffId).execution.requestId;
      const reviewerPrompt = await waitForMatchingPrompt(f, answering, (entry) => entry.request.requestId === reviewerRequestId);
      f.sessionController.acceptPrompt(reviewerPrompt.request.sessionId);
      await reviewGate.started.promise;
      projectPromptRequest(f, reviewerPrompt.agent, reviewerPrompt.request);
      const reviewerRoute = await f.runtime.request(reviewerPrompt.agent, 1);
      await f.runtime.stream(reviewerPrompt.agent, reviewerRoute, () => (async function* () { yield 'synthetic independent-review stream'; })());
      const reviewerTool = reviewerPrompt.agent.ctx.tools.get('workbench_manage_goal_workflow', reviewerPrompt.agent);
      const submittedStep = f.product.goalWorkflow.get(f.handoff.id).steps[0];
      await f.runtime.agentRegistry.withInitiator(reviewerPrompt.agent, () => reviewerTool.execute({ operation: 'review', handoffId: f.handoff.id,
        stepId: step.id, decision: 'accept', note: '受控等待后仅对恢复结果进行独立复核', attempt: submittedStep.attempt,
        resultDigest: submittedStep.attempts.at(-1).resultDigest,
        checks: submittedStep.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: '合成审查证据' })) },
      { agent: reviewerPrompt.agent, name: reviewerTool.name }));
      const reviewResult = { version: 1, summary: '独立复核已完成', metrics: [] };
      f.sessionController.appendEvents(reviewerPrompt.request.sessionId, [
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify(reviewResult) }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ]);
      reviewGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify(reviewResult) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 200 && f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(reviewerHandoffId)?.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(reviewerHandoffId).status).toBe('completed');
      expect(f.product.goalWorkflow.get(f.handoff.id).steps[0].status).toBe('accepted');
      expect(f.product.invokeOwnerAction('getGoalWorkflowContinuation', [f.handoff.id]).status).toBe('complete');
      const promptCount = f.sessionController.prompts.length;
      const duplicate = await f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: decision.decision_id,
        expectedVersion: decision.version, optionId: 'continue' }]);
      expect(duplicate.alreadyAnswered).toBe(true);
      expect(f.sessionController.prompts).toHaveLength(promptCount);
      expect(providerCalls).toBe(3);
    } finally {
      gate.release.resolve({ frames: [] });
      resumedGate.release.resolve({ frames: [] });
      reviewGate.release.resolve({ frames: [] });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 30_000);

  it('keeps a revoked-source decision gated until a new Owner grant replaces its stale binding', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 8 });
    f.executor.onHandoffTerminal = f.product.onHandoffTerminal;
    const reviewer = await f.store.createAgent({ name: '撤销后待审查者', projectName: '合成项目', description: '撤销前不派发审查' });
    const step = f.product.goalWorkflow.update({ handoffId: f.handoff.id, action: 'plan', acceptanceMode: 'itemized',
      steps: [{ title: '撤销后保持待决', acceptance: '结果仅作来源证据' }] }).steps[0];
    const assigned = { assigneeAgentIds: { [step.id]: f.employee.id }, reviewerAgentIds: { [step.id]: reviewer.id } };
    const gate = { started: deferred(), release: deferred() };
    const reviewerGate = { started: deferred(), release: deferred() };
    f.sessionController.setNextFollowGate(gate);
    f.sessionController.setNextFollowGate(reviewerGate);
    try {
      const preview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      const issuing = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 8, maxDispatches: 2 }]);
      const requestId = goalWorkflowRequestIdFor(f.handoff.id, step.id, 1);
      let childId = null;
      for (let attempt = 0; attempt < 500 && !childId; attempt += 1) {
        childId = f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId)?.handoff_id ?? null;
        if (!childId) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const entry = await f.sessionController.waitForPrompt((item) => item.request.requestId === f.store.getHandoff(childId).execution.requestId);
      projectPromptRequest(f, entry.agent, entry.request);
      f.sessionController.acceptPrompt(entry.request.sessionId);
      await gate.started.promise;
      await issuing;
      const route = await f.runtime.request(entry.agent, 1);
      await f.runtime.stream(entry.agent, route, () => (async function* () { yield 'decision question'; })());
      const tool = entry.agent.ctx.tools.get('workbench_manage_goal_workflow', entry.agent);
      await f.runtime.agentRegistry.withInitiator(entry.agent, () => tool.execute({ operation: 'ask-owner', handoffId: f.handoff.id,
        question: '在来源授权有效时继续吗？', options: [
          { id: 'continue', label: '继续', impact: '只执行剩余原步骤', effect: 'continue' },
          { id: 'pause', label: '暂停', impact: '等待重新授权', effect: 'stay_paused' },
        ], recommendedOptionId: 'continue' }, { agent: entry.agent, name: tool.name }));
      projectPromptRequest(f, entry.agent, entry.request, 1);
      const finalizer = await f.runtime.request(entry.agent, 1);
      await f.runtime.stream(entry.agent, finalizer, () => (async function* () { yield 'strict JSON finalizer'; })());
      gate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '来源授权撤销前完成', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 100 && f.store.getHandoff(childId).execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const decision = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_decisions WHERE root_handoff_id=?').get(f.handoff.id);
      const readDecisions = () => f.product.goalWorkflowContinuation.listWorkspaceDecisions();
      expect(readDecisions()).toMatchObject([{ decisionId: decision.decision_id, status: 'pending_user', answerReady: true }]);
      const expiresAt = f.product.goalWorkflowContinuation.get(f.handoff.id).expiresAt;
      const setGrantExpiry = f.store.db.prepare('UPDATE workbench_goal_workflow_continuations SET expires_at=? WHERE grant_id=?');
      try {
        setGrantExpiry.run(Date.now() - 1, decision.grant_id);
        expect(readDecisions()).toMatchObject([{ decisionId: decision.decision_id, status: 'stale',
          needsBindingReview: true, waitState: 'binding-review', answerReady: false }]);
      } finally { setGrantExpiry.run(expiresAt, decision.grant_id); }
      const setOptions = f.store.db.prepare('UPDATE workbench_goal_workflow_decisions SET options_json=? WHERE decision_id=?');
      try {
        setOptions.run('{}', decision.decision_id);
        expect(readDecisions()).toMatchObject([{ decisionId: decision.decision_id, status: 'stale',
          reason: 'decision-data-invalid', needsBindingReview: true, answerReady: false }]);
      } finally { setOptions.run(decision.options_json, decision.decision_id); }
      const independentReview = f.store.createReviewRequest({ handoffId: childId, risk: 'ordinary',
        rationale: '独立质量复核保留', authorizationRef: 'synthetic-original-scope' });
      const native = f.store.getNativeTextAuthorization(childId);
      await f.product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: childId, authorizationId: native.authorizationId }]);
      expect(readDecisions()).toMatchObject([{ decisionId: decision.decision_id, status: 'pending_user',
        needsBindingReview: true, waitState: 'binding-review', answerReady: false }]);
      await expect(f.product.invokeOwnerAction('answerGoalWorkflowDecision', [{ decisionId: decision.decision_id,
        expectedVersion: decision.version, optionId: 'continue' }])).rejects.toThrow('goal-workflow-decision-binding-stale');
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_decisions WHERE decision_id=?').get(decision.decision_id).status).toBe('stale');
      await expect(f.product.invokeOwnerAction('resumeGoalWorkflowContinuation', [f.handoff.id]))
        .rejects.toThrow('goal-workflow-continuation-awaiting-user-decision');
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=?')
        .get(f.handoff.id).count).toBe(1);
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(readDecisions()).toMatchObject([{ decisionId: decision.decision_id, status: 'stale',
        needsBindingReview: true, waitState: 'binding-review', answerReady: false, attempt: 1 }]);
      expect(f.product.goalWorkflowContinuation.listWorkspaceDecisions(new Set([childId]))).toEqual([]);

      const renewal = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      expect(renewal.carriedDecisions).toEqual([]);
      const reissuing = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: renewal.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 8, maxDispatches: renewal.maxDispatches }]);
      const reviewerPrompt = await Promise.race([reissuing.then(() => null),
        f.sessionController.waitForPrompt((item) => item.request.requestId !== entry.request.requestId)]);
      expect(reviewerPrompt).toBeTruthy();
      f.sessionController.acceptPrompt(reviewerPrompt.request.sessionId);
      await reviewerGate.started.promise;
      const newGrant = await reissuing;
      expect(newGrant.grantId).not.toBe(decision.grant_id);
      expect(readDecisions()).toEqual([]);
      expect(f.product.goalWorkflowContinuation.get(f.handoff.id).decisions).toMatchObject([{
        decisionId: decision.decision_id, status: 'stale', grantId: decision.grant_id,
        attempt: 1, resultSummary: '来源授权撤销前完成', answerReady: false,
      }]);
      expect(f.store.listReviewRequests({ handoffIds: [childId] })).toMatchObject([{
        id: independentReview.id, status: 'pending_review',
      }]);
      expect(f.store.getNativeTextAuthorization(childId)).toMatchObject({ authorizationId: native.authorizationId, status: 'revoked' });
      expect(f.sessionController.prompts).toHaveLength(2);
    } finally {
      gate.release.resolve({ frames: [] });
      reviewerGate.release.resolve({ frames: [] });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 30_000);

  it('starts two authorized workflow stages through separate Native executor and independent review tasks', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    const reviewer = await f.store.createAgent({ name: '合成独立审查者', projectName: '合成项目', description: '独立核对结果' });
    const steps = [
      { title: '合成阶段一', acceptance: '阶段一结果存在\n阶段一结果可核对' },
      { title: '合成阶段二', acceptance: '阶段二结果存在\n阶段二结果可核对' },
    ];
    f.product.actions.updateGoalWorkflow({ handoffId: f.handoff.id, action: 'plan', acceptanceMode: 'itemized', steps });
    const plan = f.product.goalWorkflow.get(f.handoff.id);
    const assigned = { assigneeAgentIds: Object.fromEntries(plan.steps.map((step) => [step.id, f.employee.id])),
      reviewerAgentIds: Object.fromEntries(plan.steps.map((step) => [step.id, reviewer.id])) };
    const preview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
    const requests = plan.steps.flatMap((step) => [
      { requestId: goalWorkflowRequestIdFor(f.handoff.id, step.id, 1), role: 'executor', stepId: step.id },
      { requestId: goalWorkflowRequestIdFor(f.handoff.id, `${step.id}:review`, 1), role: 'reviewer', stepId: step.id },
    ]);
    const gates = requests.map(() => ({ started: deferred(), release: deferred() }));
    for (const gate of gates) f.sessionController.setNextFollowGate(gate);

    let issueError = null;
    const waitForTaskPrompt = async (requestId) => {
      let request = null;
      for (let attempt = 0; attempt < 500 && !request; attempt += 1) {
        const task = f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
        const handoff = task?.handoff_id ? f.store.getHandoff(task.handoff_id) : null;
        request = handoff?.execution.requestId ?? null;
        if (!request && issueError) throw issueError;
        if (!request) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (!request) throw new Error(`workflow request claim timeout:${JSON.stringify({ requestId,
        issueError: issueError?.message ?? null, prompts: f.sessionController.prompts.map((item) => ({ requestId: item.requestId, sessionId: item.sessionId })), workflow: f.product.goalWorkflow.get(f.handoff.id),
        terminalErrors: f.terminalErrors,
        continuation: f.product.actions.getGoalWorkflowContinuation(f.handoff.id), handoffs: f.store.listHandoffs().map((item) => ({ id: item.id,
          requestId: item.requestId, status: item.execution.status, error: item.execution.error })) })}`);
      return f.sessionController.waitForPrompt((item) => item.request.requestId === request);
    };
    const completeNativeTask = async (requestId, gate, summary, review = null) => {
      const entry = await waitForTaskPrompt(requestId);
      projectPromptRequest(f, entry.agent, entry.request);
      f.sessionController.acceptPrompt(entry.request.sessionId);
      await gate.started.promise;
      let route;
      try { route = await f.runtime.request(entry.agent, 1); }
      catch (error) {
        throw new Error(`${error.message}: ${JSON.stringify({ requestId, childId: entry.request.requestId,
          continuation: f.product.actions.getGoalWorkflowContinuation(f.handoff.id),
          execution: f.store.getHandoff(entry.request.handoffId)?.execution ?? null })}`);
      }
      try { await f.runtime.stream(entry.agent, route, () => (async function* () { yield `synthetic ${summary}`; })()); }
      catch (error) {
        const task = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
        throw new Error(`${error.message}: ${JSON.stringify({ requestId, taskStatus: task?.status, taskHandoffId: task?.handoff_id,
          executionRequestId: f.store.getHandoff(task?.handoff_id)?.execution.requestId,
          authorization: f.store.getNativeTextAuthorization(task?.handoff_id), continuation: f.product.actions.getGoalWorkflowContinuation(f.handoff.id) })}`);
      }
      if (review) {
        const tool = entry.agent.ctx.tools.get('workbench_manage_goal_workflow', entry.agent);
        const step = f.product.goalWorkflow.get(f.handoff.id).steps.find((item) => item.id === review.stepId);
        await f.runtime.agentRegistry.withInitiator(entry.agent, () => tool.execute({ operation: 'review', handoffId: f.handoff.id,
          stepId: review.stepId, decision: 'accept', note: '合成独立审查通过', attempt: step.attempt,
          resultDigest: step.attempts.at(-1).resultDigest,
          checks: step.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: '合成证据已核对' })) },
        { agent: entry.agent, name: tool.name }));
        if (step.id === f.product.goalWorkflow.get(f.handoff.id).steps.at(-1)?.id) {
          const promptsBeforeResume = f.sessionController.prompts.length;
          await f.product.invokeOwnerAction('resumeGoalWorkflowContinuation', [f.handoff.id]);
          expect(f.product.goalWorkflow.get(f.handoff.id).steps.every((item) => item.status === 'accepted')).toBe(true);
          expect(f.product.actions.getGoalWorkflowContinuation(f.handoff.id).status).toBe('dispatch-limit-reached');
          expect(f.store.db.prepare('SELECT status,dispatches FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?')
            .get(f.handoff.id)).toMatchObject({ status: 'active', dispatches: 4 });
          expect(f.sessionController.prompts).toHaveLength(promptsBeforeResume);
        }
      }
      gate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary, metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      const childId = f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId)?.handoff_id;
      for (let attempt = 0; attempt < 50 && f.store.getHandoff(childId)?.execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const child = f.store.getHandoff(childId);
      expect(child?.execution).toMatchObject({ status: 'completed', result: { summary, metrics: [] } });
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const task = f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
        if (task?.status === 'completed' || task?.status === 'unknown') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId).status).toBe('completed');
      return child;
    };

    try {
      const issue = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 8, maxDispatches: 4 }])
        .catch((error) => { issueError = error; throw error; });
      for (const [index, task] of requests.entries()) {
        const completion = completeNativeTask(task.requestId, gates[index], `${task.role} ${task.stepId} completed`,
          task.role === 'reviewer' ? { stepId: task.stepId } : null);
        if (index === 0) await issue;
        await completion;
      }
      const continuation = await f.product.invokeOwnerAction('getGoalWorkflowContinuation', [f.handoff.id]);
      expect(continuation).toMatchObject({ status: 'complete', modelRequests: 4, dispatches: 4, tasks: expect.any(Array) });
      expect(continuation.tasks).toHaveLength(4);
      expect(continuation.tasks.every((task) => task.status === 'completed')).toBe(true);
      expect(f.product.goalWorkflow.get(f.handoff.id).steps.every((step) => step.status === 'accepted')).toBe(true);
      expect(f.store.db.prepare('SELECT model_requests FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?').get(f.handoff.id).model_requests).toBe(4);
      expect(f.store.db.prepare('SELECT SUM(model_requests) AS total FROM workbench_native_text_authorizations WHERE handoff_id IN (SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=?)').get(f.handoff.id).total).toBe(4);
    } finally {
      for (const gate of gates) gate.release.resolve({ frames: [] });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 30_000);

  it('keeps cumulative usage and prior grant audit when the Owner renews an exhausted workflow budget', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    const reviewer = await f.store.createAgent({ name: '续签后独立审查者', projectName: '合成项目', description: '核对已完成结果' });
    const planned = f.product.goalWorkflow.update({ handoffId: f.handoff.id, action: 'plan', acceptanceMode: 'itemized', steps: [
      { title: '额度内执行', acceptance: '结果可核验' },
    ] }).steps[0];
    const assigned = { assigneeAgentIds: { [planned.id]: f.employee.id }, reviewerAgentIds: { [planned.id]: reviewer.id } };
    const firstGate = { started: deferred(), release: deferred() };
    const secondGate = { started: deferred(), release: deferred() };
    f.sessionController.setNextFollowGate(firstGate);
    f.sessionController.setNextFollowGate(secondGate);
    let issueError = null;
    const waitForWorkflowPrompt = async (requestId) => {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const task = f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
        const handoff = task?.handoff_id ? f.store.getHandoff(task.handoff_id) : null;
        if (handoff?.execution.requestId) return f.sessionController.waitForPrompt((item) => item.request.requestId === handoff.execution.requestId);
        if (issueError) throw issueError;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('goal-workflow-native-request-not-claimed');
    };
    const runStage = async (requestId, gate, summary, review = false) => {
      const { request, agent } = await waitForWorkflowPrompt(requestId);
      projectPromptRequest(f, agent, request);
      f.sessionController.acceptPrompt(request.sessionId);
      await gate.started.promise;
      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield `synthetic ${summary}`; })());
      if (review) {
        const current = f.product.goalWorkflow.get(f.handoff.id).steps[0];
        const tool = agent.ctx.tools.get('workbench_manage_goal_workflow', agent);
        await f.runtime.agentRegistry.withInitiator(agent, () => tool.execute({ operation: 'review', handoffId: f.handoff.id,
          stepId: current.id, decision: 'accept', note: '续签后的独立审查通过', attempt: current.attempt,
          resultDigest: current.attempts.at(-1).resultDigest,
          checks: current.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: '合成证据已核对' })) },
        { agent, name: tool.name }));
      }
      gate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary, metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      const childId = f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId).handoff_id;
      for (let attempt = 0; attempt < 100 && f.store.getHandoff(childId)?.execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(childId)?.execution.status).toBe('completed');
    };
    try {
      const preview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      const initialIssue = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 1, maxDispatches: 2 }])
        .catch((error) => { issueError = error; throw error; });
      const firstRequestId = goalWorkflowRequestIdFor(f.handoff.id, planned.id, 1);
      const firstTask = runStage(firstRequestId, firstGate, '额度内结果完成');
      await waitForWorkflowPrompt(firstRequestId);
      f.sessionController.acceptPrompt();
      await initialIssue;
      await firstTask;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const row = f.product.actions.getGoalWorkflowContinuation(f.handoff.id);
        const task = f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(firstRequestId);
        if (row?.status === 'budget-exhausted' && task?.status === 'completed') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.product.actions.getGoalWorkflowContinuation(f.handoff.id)).toMatchObject({ status: 'budget-exhausted', modelRequests: 1, dispatches: 1 });
      const firstGrant = f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?').get(f.handoff.id);
      const renewalPreview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      const renew = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: renewalPreview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 2, maxDispatches: 2 }]);
      const reviewerRequestId = goalWorkflowRequestIdFor(f.handoff.id, `${planned.id}:review`, 1);
      const reviewerRun = runStage(reviewerRequestId, secondGate, '独立审查完成', true);
      const reviewerPrompt = await waitForWorkflowPrompt(reviewerRequestId);
      f.sessionController.acceptPrompt(reviewerPrompt.request.sessionId);
      await renew;
      await reviewerRun;

      const grants = f.store.db.prepare(`SELECT grant_id AS grantId,status,dispatches,model_requests AS modelRequests
        FROM workbench_goal_workflow_continuations WHERE root_handoff_id=? ORDER BY rowid`).all(f.handoff.id);
      expect(grants).toHaveLength(2);
      expect(grants[0]).toMatchObject({ grantId: firstGrant.grant_id, status: 'superseded', dispatches: 1, modelRequests: 1 });
      expect(grants[1]).toMatchObject({ status: 'complete', dispatches: 2, modelRequests: 2 });
      expect(f.product.goalWorkflow.get(f.handoff.id).steps[0].status).toBe('accepted');
      expect(f.store.db.prepare('SELECT SUM(model_requests) AS total FROM workbench_native_text_authorizations WHERE handoff_id IN (SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE root_handoff_id=?)').get(f.handoff.id).total).toBe(2);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 30_000);

  it('keeps a paused result after route drift and cancellation cannot relaunch a stage', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    const reviewer = await f.store.createAgent({ name: '路线变更审查者', projectName: '合成项目', description: '检查剩余阶段路线' });
    const planned = f.product.goalWorkflow.update({ handoffId: f.handoff.id, action: 'plan', acceptanceMode: 'itemized', steps: [
      { title: '暂停前阶段', acceptance: '结果可核验' },
    ] }).steps[0];
    const assigned = { assigneeAgentIds: { [planned.id]: f.employee.id }, reviewerAgentIds: { [planned.id]: reviewer.id } };
    const gate = { started: deferred(), release: deferred() };
    f.sessionController.setNextFollowGate(gate);
    let issueError = null;
    try {
      const preview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      const issue = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 3, maxDispatches: 2 }])
        .catch((error) => { issueError = error; throw error; });
      const requestId = goalWorkflowRequestIdFor(f.handoff.id, planned.id, 1);
      let child = null;
      for (let attempt = 0; attempt < 500 && !child?.execution.requestId; attempt += 1) {
        const task = f.store.db.prepare('SELECT handoff_id FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(requestId);
        child = task?.handoff_id ? f.store.getHandoff(task.handoff_id) : null;
        if (!child && issueError) throw issueError;
        if (!child?.execution.requestId) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const entry = await f.sessionController.waitForPrompt((item) => item.request.requestId === child.execution.requestId);
      projectPromptRequest(f, entry.agent, entry.request);
      f.sessionController.acceptPrompt(entry.request.sessionId);
      await issue;
      await gate.started.promise;
      const route = await f.runtime.request(entry.agent, 1);
      await f.runtime.stream(entry.agent, route, () => (async function* () { yield 'synthetic paused result'; })());
      await f.product.invokeOwnerAction('pauseGoalWorkflowContinuation', [f.handoff.id]);
      gate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '暂停前阶段结果', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 100 && f.store.getHandoff(child.id)?.execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(child.id)?.execution.result).toMatchObject({ summary: '暂停前阶段结果', metrics: [] });
      expect(f.product.actions.getGoalWorkflowContinuation(f.handoff.id)).toMatchObject({ status: 'paused', reason: 'owner-paused', modelRequests: 1 });
      f.store.db.prepare(`INSERT INTO workbench_agent_model_selections(agent_id,provider_id,model_id,updated_at)
        VALUES(?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET provider_id=excluded.provider_id,model_id=excluded.model_id,updated_at=excluded.updated_at`)
        .run(reviewer.id, selectedProvider, selectedModel, new Date().toISOString());
      await expect(f.product.invokeOwnerAction('resumeGoalWorkflowContinuation', [f.handoff.id]))
        .rejects.toThrow('goal-workflow-continuation-binding-stale');
      expect(f.sessionController.prompts).toHaveLength(1);
      await f.product.invokeOwnerAction('cancelGoalWorkflowContinuation', [f.handoff.id]);
      await f.product.goalWorkflowContinuation.onTerminal(child.id);
      await expect(f.product.invokeOwnerAction('resumeGoalWorkflowContinuation', [f.handoff.id]))
        .rejects.toThrow('goal-workflow-continuation-not-paused');
      expect(f.product.actions.getGoalWorkflowContinuation(f.handoff.id).status).toBe('cancelled');
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.sessionController.createCount).toBe(1);
    } finally {
      gate.release.resolve({ frames: [] });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 30_000);

  it('reopens an unknown workflow attempt as read-only and never replays its prompt', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    const reviewer = await f.store.createAgent({ name: '未知结果审查者', projectName: '合成项目', description: '不得自动接续' });
    const planned = f.product.goalWorkflow.update({ handoffId: f.handoff.id, action: 'plan', steps: [
      { title: '结果未知阶段', acceptance: '存在可核验证据' },
    ] }).steps[0];
    const assigned = { assigneeAgentIds: { [planned.id]: f.employee.id }, reviewerAgentIds: { [planned.id]: reviewer.id } };
    const gate = { started: deferred(), release: deferred() };
    f.sessionController.setNextFollowGate(gate);
    let replacementExecutor = null;
    let reopened = null;
    let originalComponentsClosed = false;
    try {
      const preview = await f.product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned }]);
      const issue = f.product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: f.handoff.id, ...assigned,
        expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, maxModelRequests: 3, maxDispatches: 2 }]);
      const taskRequestId = goalWorkflowRequestIdFor(f.handoff.id, planned.id, 1);
      let task = null;
      let child = null;
      for (let attempt = 0; attempt < 500 && !child?.execution.requestId; attempt += 1) {
        task = f.store.db.prepare('SELECT handoff_id,status FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(taskRequestId);
        child = task?.handoff_id ? f.store.getHandoff(task.handoff_id) : null;
        if (!child?.execution.requestId) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const { request, agent } = await f.sessionController.waitForPrompt((item) => item.request.requestId === child.execution.requestId);
      projectPromptRequest(f, agent, request);
      f.sessionController.acceptPrompt(request.sessionId);
      await issue;
      await gate.started.promise;
      f.sessionController.appendEvents(request.sessionId, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }]);
      gate.release.resolve({ frames: [] });
      for (let attempt = 0; attempt < 100 && f.store.getHandoff(child.id)?.execution.status !== 'interrupted'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(child.id).execution).toMatchObject({ status: 'interrupted', result: null,
        sessionId: request.sessionId, requestId: request.requestId });
      for (let attempt = 0; attempt < 100 && f.store.db.prepare('SELECT status FROM workbench_goal_workflow_continuation_tasks WHERE request_id=?').get(taskRequestId)?.status !== 'unknown'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.product.actions.getGoalWorkflowContinuation(f.handoff.id).status).toBe('unknown-result');
      expect(f.store.executionSlotCounts()).toMatchObject({ activeCount: 1 });
      const promptCount = f.sessionController.prompts.length;
      const createCount = f.sessionController.createCount;

      await f.executor.dispose();
      await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
      f.store.close();
      stores.splice(stores.indexOf(f.store), 1);
      originalComponentsClosed = true;
      reopened = new WorkbenchStore(f.stateDir);
      stores.push(reopened);
      const workflow = createGoalWorkflowService(reopened);
      const continuation = createGoalWorkflowContinuation({ store: reopened, workflow,
        resolveRoute: async () => ({ provider, model: defaultModel, modelSelection: { source: 'dsh-default', selection: null } }),
        issueNativeAuthorization: async () => { throw new Error('unknown-attempt-must-not-issue'); },
        startHandoff: async () => { throw new Error('unknown-attempt-must-not-start'); } });
      const afterOpen = reopened.getHandoff(child.id);
      expect(afterOpen.execution).toMatchObject({ status: 'interrupted', sessionId: request.sessionId, requestId: request.requestId });
      expect(continuation.get(f.handoff.id).status).toBe('unknown-result');
      f.runtime.agents.delete(request.sessionId);
      replacementExecutor = new HandoffExecutor({ store: reopened, sessionController: f.sessionController, cwd: f.stateDir,
        agentRegistry: f.runtime.agentRegistry, sessionTitle: f.runtime.sessionTitle, defineTool: (definition) => definition,
        createUserMessage: (message) => message, boundContextSummary: (summary) => summary,
        authorizeNativeTaskRequest: () => false,
        onHandoffTerminal: (handoffId) => continuation.onTerminal(handoffId) });
      await replacementExecutor.reconcile(child.id);
      for (let attempt = 0; attempt < 100 && f.sessionController.followCount < 2; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.sessionController.followCount).toBeGreaterThanOrEqual(2);
      for (let attempt = 0; attempt < 100 && reopened.getHandoff(child.id).execution.status !== 'failed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(reopened.getHandoff(child.id).execution).toMatchObject({ status: 'failed', sessionId: request.sessionId, requestId: request.requestId });
      expect(continuation.get(f.handoff.id).status).toBe('failed-result');
      await expect(continuation.resume(f.handoff.id)).rejects.toThrow('goal-workflow-continuation-failed-result-review-required');
      await continuation.onTerminal(child.id);
      expect(reopened.getHandoff(child.id).execution).toMatchObject({ status: 'failed', sessionId: request.sessionId, requestId: request.requestId });
      expect(f.sessionController.prompts).toHaveLength(promptCount);
      expect(f.sessionController.createCount).toBe(createCount);
    } finally {
      gate.release.resolve({ frames: [] });
      f.sessionController.acceptPrompt();
      await replacementExecutor?.dispose();
      if (!originalComponentsClosed) {
        await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
      }
    }
  }, 30_000);

  it('does not permit an ungranted query to fall back to trusted-scope or OS execution', async () => {
    const f = await fixture({ query: true, allowArchiveExcerpts: false });
    try {
      f.store.db.prepare('DELETE FROM workbench_native_text_authorizations WHERE handoff_id=?').run(f.handoff.id);
      expect(() => f.store.assertExecutionIsolation({ handoffId: f.handoff.id, phase: 'queue' }))
        .toThrow('query-native-authorization-required');
      await expect(f.product.authorizeNativeToolOperation({ handoffId: f.handoff.id, employeeId: f.handoff.agentId,
        sessionId: 'synthetic-session', requestId: 'synthetic-request', toolName: 'workbench_task_memory', operation: 'read' }))
        .resolves.toBe(false);
    } finally {
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('runs a persisted direct query only through Native, denies business tools, and completes without metric writes', async () => {
    const f = await fixture({ query: true, allowArchiveExcerpts: false, maxModelRequests: 2 });
    const gate = { started: deferred(), release: deferred() };
    f.sessionController.setFirstFollowGate(gate);
    try {
      expect(f.handoff.snapshot.purpose).toBe('query');
      const replay = f.store.createHandoff({ requestId: f.handoff.requestId, goal: f.handoff.goal,
        cardId: f.handoff.cardId, agentId: f.handoff.agentId, query: true });
      expect(replay.id).toBe(f.handoff.id);
      expect(() => f.store.createHandoff({ requestId: f.handoff.requestId, goal: f.handoff.goal,
        cardId: f.handoff.cardId, agentId: f.handoff.agentId })).toThrow('request-id-conflict');
      expect(() => f.store.createHandoff({ requestId: randomUUID(), goal: f.handoff.goal,
        cardId: f.handoff.cardId, agentId: f.handoff.agentId, query: false })).toThrow('invalid-handoff-query');
      expect(() => f.store.createHandoff({ requestId: randomUUID(), goal: f.handoff.goal,
        cardId: f.handoff.cardId, agentId: f.handoff.agentId, query: true, temporaryReason: 'temporary' }))
        .toThrow('handoff-query-temporary-assignment-unsupported');

      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      expect(request.content[0].text).toContain('请直接回答用户的问题');
      expect(request.content[0].text).toContain('metrics":[]');
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      await gate.started.promise;
      expect(agent.ctx.tools.get('workbench_task_memory', agent)).toBeUndefined();
      expect(agent.ctx.tools.get('workbench_manage_goal_workflow', agent)).toBeUndefined();
      expect(agent.ctx.tools.get('workbench_delegate_temporary_subagent', agent)).toBeUndefined();
      expect(agent.ctx.tools.get('workbench_save_task_checkpoint', agent)).toBeDefined();
      expect(agent.ctx.tools.restrict).not.toHaveBeenCalled();
      expect(() => f.runtime.agentRegistry.withInitiator(agent,
        () => f.executor.resolveCurrentAgentContext({ action: 'employee-subagent' }))).toThrow('query-business-tool-forbidden');
      expect(f.executor.allowsGovernanceToolExecution({ agent, name: 'workbench_task_memory' })).toBe(false);
      expect(f.executor.allowsGovernanceToolExecution({ agent, name: 'workbench_delegate_temporary_subagent' })).toBe(false);

      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic direct answer'; })());
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(1);
      expect(f.scheduler.diagnostics().modelRoutes).toEqual([expect.objectContaining({ provider: f.grant.provider, model: f.grant.model,
        count: 1, outcomes: expect.objectContaining({ completed: 1 }), active: 0, queued: 0 })]);
      const running = f.store.getHandoff(f.handoff.id);
      const gateInput = { handoffId: f.handoff.id, employeeId: f.handoff.agentId, sessionId: agent.session.id,
        requestId: running.execution.requestId, toolName: 'workbench_task_memory', operation: 'read' };
      await expect(f.product.authorizeNativeToolOperation(gateInput)).resolves.toBe(false);
      expect(f.product.authorizeSubagentDelegation({ context: { handoffId: f.handoff.id }, handoff: f.handoff, phase: 'reserve' }))
        .toMatchObject({ authorized: false });
      const current = f.store.getHandoff(f.handoff.id);
      expect(() => f.store.completeHandoffExecution(f.handoff.id, current.execution.sessionId,
        { summary: 'invalid metric write', metrics: [{ id: 'forbidden-metric', value: 99 }] }, current.execution.requestId))
        .toThrow('query-metric-write-forbidden');

      gate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '合成查询回答', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 30 && f.store.getHandoff(f.handoff.id).execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'completed',
        result: { summary: '合成查询回答', metrics: [] } });
    } finally {
      gate.release.resolve({ error: new Error('test cleanup') });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('turns one explicitly authorized CEO request into a proposal and leaves the confirmed first task pending', async () => {
    const f = await fixture();
    const gate = { started: deferred(), release: deferred() };
    f.sessionController.setFirstFollowGate(gate);
    const invoke = (method, input) => f.product.invokeOwnerAction(method, [input]);
    const goal = '给合成Native任务整理安装说明';
    try {
      const target = await invoke('saveCeoPlanningTarget', { requestId: randomUUID(), goal });
      const input = { targetId: target.id };
      const initial = await invoke('prepareCeoGoalPlan', input);
      expect(() => f.executor.start(initial.handoffId)).toThrow('ceo-plan-scope-unavailable');
      const authorize = async (handoffId, maxModelRequests = 1) => {
        const preview = await invoke('getNativeTextAuthorizationPreview', { handoffId });
        expect(preview.archiveExcerptsAvailable).toBe(false);
        return invoke('issueNativeTextAuthorization', { handoffId, maxModelRequests, expiresAt: Date.now() + 60_000,
          expectedPreviewDigest: preview.previewDigestWithoutArchive, allowArchiveExcerpts: false, allowDshFileTools: false });
      };
      await expect(authorize(initial.handoffId, 2)).rejects.toThrow('ceo-plan-authorization-changed');
      await authorize(initial.handoffId);
      f.store.updateUnassignedTargetCard({ ...input, expectedCardId: null, cardId: f.card.id });
      expect(() => f.executor.start(initial.handoffId)).toThrow('ceo-plan-scope-unavailable');

      const prepared = await invoke('prepareCeoGoalPlan', { ...input, previousHandoffId: initial.handoffId });
      await authorize(prepared.handoffId);
      const starting = f.executor.start(prepared.handoffId);
      const { request, agent } = await waitForPrompt(f, starting);
      expect(agent.ctx.tools.restrict).toHaveBeenCalledExactlyOnceWith({ allow: [] });
      expect(agent.ctx.tools.get('workbench_save_task_checkpoint', agent)).toBeUndefined();
      projectPromptRequest(f, agent, request);
      const prompt = request.content[0].text;
      expect(prompt).toContain(goal);
      const members = JSON.parse(/^候选成员（M 开头）：(.+)$/mu.exec(prompt)[1]);
      const cards = JSON.parse(/^候选卡片（C 开头）：(.+)$/mu.exec(prompt)[1]);
      const member = members.find(candidate => candidate.name === f.employee.name && candidate.projectName === f.employee.projectName);
      const card = cards.find(candidate => candidate.title === f.card.title && candidate.projectName === f.card.projectName);
      expect(member).toMatchObject({ ref: expect.stringMatching(/^M\d+$/u) });
      expect(card).toMatchObject({ ref: expect.stringMatching(/^C\d+$/u), ownerRef: member.ref });
      expect(prompt).not.toContain(f.employee.id);
      expect(prompt).not.toContain(f.card.id);
      expect(prompt).not.toContain('SYNTHETIC_PRIVATE_MARKER');
      expect(prompt).not.toContain(f.card.description);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      await gate.started.promise;
      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic CEO draft'; })());
      expect(f.store.getNativeTextAuthorization(prepared.handoffId).modelRequests).toBe(1);
      const plan = { kind: 'existing', cardId: f.card.id, ownerId: f.employee.id, reason: '沿用现有业务卡片',
        steps: [{ title: '整理安装说明', acceptance: '列出安装步骤和核对方式', executionKind: 'local_text' }] };
      const modelPlan = { kind: plan.kind, cardRef: card.ref, memberRef: member.ref, reason: plan.reason,
        steps: plan.steps.map(({ title, acceptance }) => ({ title, checks: [acceptance] })) };
      gate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify(modelPlan) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      await vi.waitFor(() => expect(f.store.getHandoff(prepared.handoffId).execution.status).toBe('completed'));
      expect(agent.ctx.tools.restrict.mock.results[0].value).toHaveBeenCalledTimes(1);
      const ready = await invoke('getCeoGoalPlan', input);
      expect(ready).toMatchObject({ status: 'ready', proposal: plan });
      expect(f.store.listUnassignedTargets({ includeHandoffIds: true }).find(item => item.id === target.id).handoffId).toBeNull();
      const receipt = await invoke('applyCeoGoalPlan', { ...input, handoffId: ready.handoffId, proposalDigest: ready.proposalDigest,
        requestId: randomUUID(), plan: ready.proposal });
      expect(f.store.getHandoff(receipt.firstTaskId)).toMatchObject({ agentId: f.employee.id, cardId: f.card.id,
        execution: { status: 'pending', sessionId: null } });
      expect(f.sessionController.prompts).toHaveLength(1);
    } finally {
      f.sessionController.acceptPrompt();
      gate.release.resolve({ frames: [] });
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('answers a question-only query without a card or archive access through the real Native gate', async () => {
    const f = await fixture({ query: true, noCardQuery: true, allowArchiveExcerpts: false, maxModelRequests: 2 });
    const gate = { started: deferred(), release: deferred() };
    let followupGate = null;
    let thirdGate = null;
    f.sessionController.setFirstFollowGate(gate);
    try {
      expect(f.handoff.cardId).toBeNull();
      expect(f.handoff.snapshot.card).toBeNull();
      expect(f.handoff.snapshot.queryScope).toEqual({ version: 1, kind: 'question-only' });
      const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: f.handoff.id }]);
      expect(preview.archiveExcerptsAvailable).toBe(false);
      expect(preview.archiveDocumentPreview).toEqual({ documents: [], truncated: false });
      await expect(f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: f.handoff.id,
        expectedPreviewDigest: preview.previewDigestWithArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 2, allowArchiveExcerpts: true }])).rejects.toThrow('query-question-only-archive-forbidden');
      expect(f.store.getNativeTextAuthorization(f.handoff.id).allowArchiveExcerpts).toBe(false);

      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      const prompt = request.content[0].text;
      expect(prompt).toContain('请解释一个普通概念');
      expect(prompt).toContain('Agent 岗位指令');
      expect(prompt).toContain('未授权读取业务卡片、指标、档案正文');
      expect(prompt).not.toContain('SYNTHETIC_PRIVATE_MARKER');
      expect(prompt).not.toContain('合成项目');
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      await gate.started.promise;
      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic question answer'; })());
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(1);
      gate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '普通问题回答', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 30 && f.store.getHandoff(f.handoff.id).execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'completed',
        result: { summary: '普通问题回答', metrics: [] } });
      const thread = f.store.getQueryThread(f.handoff.snapshot.queryThread.threadId);
      expect(thread.turns).toHaveLength(1);
      class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
      const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
      const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, f.store, f.executor, f.product);
      const guest = new Service({ invocation: { peer: { principal: { kind: 'guest' } } } }, f.store, f.executor, f.product);
      const followupInput = queryFollowupInput().parse({ threadId: thread.threadId, requestId: randomUUID(), goal: '请用一个例子解释刚才的回答' });
      await expect(guest.createQueryFollowup(followupInput)).rejects.toThrow('owner-required');
      await expect(owner.invokeBrowserBridge('createQueryFollowup', [followupInput])).rejects.toThrow('unknown-browser-bridge-method');
      const followup = await owner.createQueryFollowup(followupInput);
      expect((await owner.createQueryFollowup(followupInput)).id).toBe(followup.id);
      await expect(owner.createQueryFollowup({ ...followupInput, goal: '同一请求ID不能换问题' })).rejects.toThrow('query-thread-request-id-conflict');
      expect(followup.snapshot.queryThread).toEqual({ threadId: thread.threadId, turnNumber: 2 });
      expect(followup.execution).toMatchObject({ status: 'pending', sessionId: null, requestId: null });
      expect(followup.snapshot.queryHistory).toEqual([{ question: f.handoff.goal, summary: '普通问题回答' }]);
      expect(f.store.getNativeTextAuthorization(followup.id)).toMatchObject({ authorizationId: f.grant.authorizationId,
        modelRequests: 1, maxModelRequests: 2, status: 'active' });

      followupGate = { started: deferred(), release: deferred() };
      f.sessionController.setFirstFollowGate(followupGate);
      const followupStart = f.executor.start(followup.id);
      const nextPrompt = await waitForMatchingPrompt(f, followupStart, ({ request: value }) => value.content?.some((part) => part.text?.includes('请用一个例子解释刚才的回答')));
      projectPromptRequest(f, nextPrompt.agent, nextPrompt.request);
      expect(nextPrompt.request.content[0].text).toContain('此前问题 1：请解释一个普通概念');
      expect(nextPrompt.request.content[0].text).toContain('此前回答摘要 1：普通问题回答');
      expect(nextPrompt.request.content[0].text).toContain('请用一个例子解释刚才的回答');
      expect(nextPrompt.request.content[0].text).toContain('最近 1 轮问题和回答摘要');
      f.sessionController.acceptPrompt(nextPrompt.request.sessionId);
      await followupStart;
      const followupRoute = await f.runtime.request(nextPrompt.agent, 1);
      await f.runtime.stream(nextPrompt.agent, followupRoute, () => (async function* () { yield 'synthetic followup answer'; })());
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(2);
      followupGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '追问回答', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 30 && f.store.getHandoff(followup.id).execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getQueryThread(thread.threadId).turns).toHaveLength(2);
      expect(f.store.getHandoff(followup.id).execution).toMatchObject({ status: 'completed', result: { summary: '追问回答', metrics: [] } });
      const thirdInput = queryFollowupInput().parse({ threadId: thread.threadId, requestId: randomUUID(), goal: '在明确新授权后继续同一问答' });
      const third = await owner.createQueryFollowup(thirdInput);
      expect(third.snapshot.queryThread).toEqual({ threadId: thread.threadId, turnNumber: 3 });
      expect(third.execution).toMatchObject({ status: 'pending', sessionId: null, requestId: null });
      expect(f.store.getNativeTextAuthorization(third.id)).toMatchObject({ authorizationId: f.grant.authorizationId, status: 'exhausted', modelRequests: 2 });
      const renewedPreview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: third.id }]);
      const renewed = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: third.id,
        expectedPreviewDigest: renewedPreview.previewDigestWithoutArchive, expiresAt: Date.now() + 120_000,
        maxModelRequests: 2, allowArchiveExcerpts: false }]);
      expect(renewed.authorizationId).not.toBe(f.grant.authorizationId);
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_native_text_authorizations WHERE handoff_id IN (?,?)')
        .get(f.handoff.id, third.id).count).toBe(2);
      expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ authorizationId: renewed.authorizationId, status: 'active', modelRequests: 0 });

      thirdGate = { started: deferred(), release: deferred() };
      f.sessionController.setFirstFollowGate(thirdGate);
      const thirdStart = f.executor.start(third.id);
      const thirdPrompt = await waitForMatchingPrompt(f, thirdStart, ({ request: value }) => value.content?.some((part) => part.text?.includes(third.goal)));
      projectPromptRequest(f, thirdPrompt.agent, thirdPrompt.request);
      f.sessionController.acceptPrompt(thirdPrompt.request.sessionId);
      await thirdStart;
      const thirdRoute = await f.runtime.request(thirdPrompt.agent, 1);
      await f.runtime.stream(thirdPrompt.agent, thirdRoute, () => (async function* () { yield 'synthetic answer after explicit renewal'; })());
      expect(f.store.getNativeTextAuthorization(third.id).modelRequests).toBe(1);
      thirdGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '同线程新授权回答', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 30 && f.store.getHandoff(third.id).execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(third.id).execution).toMatchObject({ status: 'completed', result: { summary: '同线程新授权回答', metrics: [] } });
    } finally {
      gate.release.resolve({ error: new Error('test cleanup') });
      followupGate?.release.resolve({ error: new Error('test cleanup') });
      thirdGate?.release.resolve({ error: new Error('test cleanup') });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('keeps a persisted single-turn query without a query-thread row on the original Native contract', async () => {
    const f = await fixture({ query: true, noCardQuery: true, allowArchiveExcerpts: false, maxModelRequests: 1 });
    const gate = { started: deferred(), release: deferred() };
    f.sessionController.setFirstFollowGate(gate);
    try {
      const snapshot = structuredClone(f.handoff.snapshot);
      delete snapshot.queryThread; delete snapshot.queryHistory; delete snapshot.queryHistoryOmitted;
      f.store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(JSON.stringify(snapshot), f.handoff.id);
      f.store.db.prepare('DELETE FROM workbench_query_turns WHERE thread_id=?').run(f.handoff.snapshot.queryThread.threadId);
      f.store.db.prepare('DELETE FROM workbench_query_threads WHERE thread_id=?').run(f.handoff.snapshot.queryThread.threadId);
      f.store.db.prepare('DELETE FROM workbench_native_text_authorizations WHERE handoff_id=?').run(f.handoff.id);
      const legacy = f.store.getHandoff(f.handoff.id);
      const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: legacy.id }]);
      await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: legacy.id,
        expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 1, allowArchiveExcerpts: false }]);
      expect(() => f.store.assertExecutionIsolation({ handoffId: legacy.id, phase: 'queue' })).not.toThrow();
      const starting = f.executor.start(legacy.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'legacy query dispatch'; })());
      expect(f.store.getNativeTextAuthorization(legacy.id).modelRequests).toBe(1);
      gate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '旧单轮查询回答', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 30 && f.store.getHandoff(legacy.id).execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(legacy.id).execution).toMatchObject({ status: 'completed', result: { summary: '旧单轮查询回答', metrics: [] } });
    } finally {
      gate.release.resolve({ error: new Error('test cleanup') });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('rebinds a revoked query-thread grant through the existing interrupted continuation authorization path', async () => {
    const f = await fixture({ query: true, noCardQuery: true, allowArchiveExcerpts: false, maxModelRequests: 2 });
    try {
      const threadId = f.handoff.snapshot.queryThread.threadId;
      await f.product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: f.handoff.id,
        authorizationId: f.grant.authorizationId }]);
      const sessionId = `synthetic-interrupted-${randomUUID()}`;
      const requestId = randomUUID();
      f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='interrupted',execution_session_id=?,execution_request_id=? WHERE id=?`)
        .run(sessionId, requestId, f.handoff.id);
      f.store.db.prepare(`INSERT INTO workbench_execution_queue(handoff_id,state,requested_at) VALUES(?,'claimed',?)`)
        .run(f.handoff.id, new Date().toISOString());
      const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: f.handoff.id, forContinuation: true }]);
      const renewed = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: f.handoff.id,
        forContinuation: true, expectedPreviewDigest: preview.previewDigestWithoutArchive,
        expiresAt: Date.now() + 60_000, maxModelRequests: 1, allowArchiveExcerpts: false }]);
      expect(renewed).toMatchObject({ status: 'active', modelRequests: 0 });
      expect(renewed.authorizationId).not.toBe(f.grant.authorizationId);
      expect(f.store.getQueryThread(threadId).nativeAuthorizationId).toBe(renewed.authorizationId);
      expect(f.store.db.prepare('SELECT revoked_at FROM workbench_native_text_authorizations WHERE authorization_id=?')
        .get(f.grant.authorizationId).revoked_at).toBeTruthy();
      expect(f.sessionController.prompts).toHaveLength(0);
    } finally {
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('rejects a cardless non-query in the shared Handoff codec', () => {
    const input = { requestId: randomUUID(), goal: '普通无卡交办', cardId: null, agentId: 'global-agent' };
    expect(() => handoffInput().parse(input)).toThrow();
    expect(() => handoffInput().parse({ ...input, query: true })).toThrow();
    expect(() => handoffInput().parse({ ...input, query: true, queryScope: { version: 1, kind: 'question-only', extra: true } })).toThrow();
    expect(handoffInput().parse({ ...input, query: true, queryScope: { version: 1, kind: 'question-only' } }))
      .toMatchObject({ cardId: null, query: true, queryScope: { version: 1, kind: 'question-only' } });
  });

  it('blocks another, interrupted, cancelled, or revoked query thread from inheriting the first grant', async () => {
    const f = await fixture({ query: true, noCardQuery: true, allowArchiveExcerpts: false, maxModelRequests: 3 });
    try {
      const result = JSON.stringify({ summary: '合成已完成结果', metrics: [] });
      f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_completed_at=? WHERE id=?`)
        .run(result, new Date().toISOString(), f.handoff.id);
      const other = await f.store.createHandoff({ requestId: randomUUID(), goal: '另一个无卡问题', cardId: null,
        agentId: f.employee.id, query: true, queryScope: { version: 1, kind: 'question-only' } });
      expect(() => f.store.createQueryFollowup({ threadId: other.snapshot.queryThread.threadId,
        requestId: randomUUID(), goal: '不能借用另一个线程授权' })).toThrow('query-thread-unavailable');

      f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='interrupted',execution_result_json=NULL WHERE id=?`).run(f.handoff.id);
      expect(() => f.store.createQueryFollowup({ threadId: f.handoff.snapshot.queryThread.threadId,
        requestId: randomUUID(), goal: '未知或中断结果不可自动续问' })).toThrow('query-thread-latest-turn-not-completed');

      f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?`).run(result, f.handoff.id);
      await f.product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: f.handoff.id,
        authorizationId: f.grant.authorizationId }]);
      const pendingRenewal = f.store.createQueryFollowup({ threadId: f.handoff.snapshot.queryThread.threadId,
        requestId: randomUUID(), goal: '撤回授权后等待明确新授权' });
      expect(pendingRenewal.execution.status).toBe('pending');
      expect(f.store.getNativeTextAuthorization(pendingRenewal.id)).toMatchObject({ authorizationId: f.grant.authorizationId, status: 'revoked' });
      f.store.cancelQueuedHandoff(pendingRenewal.id);
      expect(() => f.store.createQueryFollowup({ threadId: f.handoff.snapshot.queryThread.threadId,
        requestId: randomUUID(), goal: '取消终态不可复活' })).toThrow('query-thread-latest-turn-not-completed');
    } finally {
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('blocks a query follow-up when the root route, Agent instructions, scope, or authorization expiry changes', async () => {
    const f = await fixture({ query: true, noCardQuery: true, allowArchiveExcerpts: false, maxModelRequests: 3 });
    try {
      const summary = JSON.stringify({ summary: '合成已完成结果', metrics: [] });
      f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?`).run(summary, f.handoff.id);
      const input = () => ({ threadId: f.handoff.snapshot.queryThread.threadId, requestId: randomUUID(), goal: '仅用于边界核验' });

      f.store.db.prepare(`INSERT INTO workbench_agent_model_selections(agent_id,provider_id,model_id,updated_at) VALUES(?,?,?,?)`)
        .run(f.employee.id, 'changed-provider', 'changed-model', new Date().toISOString());
      expect(() => f.store.createQueryFollowup(input())).toThrow('query-thread-authorization-unavailable');
      f.store.db.prepare('DELETE FROM workbench_agent_model_selections WHERE agent_id=?').run(f.employee.id);

      await f.store.updateAgent({ id: f.employee.id, name: f.employee.name, description: f.employee.description, instructions: '变更后的合成岗位指令' });
      expect(() => f.store.createQueryFollowup(input())).toThrow('query-thread-authorization-unavailable');

      const originalSnapshot = JSON.stringify(f.handoff.snapshot);
      const changedSnapshot = { ...f.handoff.snapshot, queryScope: { version: 1, kind: 'other' } };
      f.store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(JSON.stringify(changedSnapshot), f.handoff.id);
      expect(() => f.store.createQueryFollowup(input())).toThrow();
      f.store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(originalSnapshot, f.handoff.id);
      await f.store.updateAgent({ id: f.employee.id, name: f.employee.name, description: f.employee.description, instructions: f.employee.instructions });

      f.store.db.prepare('UPDATE workbench_native_text_authorizations SET expires_at=? WHERE authorization_id=?')
        .run(Date.now() - 1, f.grant.authorizationId);
      const pendingRenewal = f.store.createQueryFollowup(input());
      expect(pendingRenewal.execution.status).toBe('pending');
      const renewalPreview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: pendingRenewal.id }]);
      expect(renewalPreview.previousAuthorization).toMatchObject({ authorizationId: f.grant.authorizationId, status: 'expired' });
    } finally {
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('rejects a same-thread follow-up when the frozen Agent has since been disabled', async () => {
    const f = await fixture({ query: true, noCardQuery: true, allowArchiveExcerpts: false, maxModelRequests: 2 });
    try {
      f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?`)
        .run(JSON.stringify({ summary: '合成已完成结果', metrics: [] }), f.handoff.id);
      f.store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(f.employee.id);
      expect(() => f.store.createQueryFollowup({ threadId: f.handoff.snapshot.queryThread.threadId,
        requestId: randomUUID(), goal: '已停用Agent不能继续追问' })).toThrow('query-thread-agent-inactive');
    } finally {
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('runs a CEO attribution scope through the Native Executor, tool guard, CAS, and final empty-metrics summary', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    const gate = { started: deferred(), release: deferred() };
    f.sessionController.setFirstFollowGate(gate);
    try {
      const target = f.store.saveUnassignedTarget({ requestId: randomUUID(), goal: '合成目标：为当前业务请求选择正确项目卡。' });
      const handoff = f.product.unassignedTargetHandoff.createAttributionHandoff(target.id);
      const toolContext = { toolName: 'workbench_manage_goal_workflow', handoffId: handoff.id, employeeId: handoff.agentId };
      for (const operation of ['inspect-target', 'attribute-target', 'plan']) {
        expect(await f.product.authorizeNativeToolOperation({ ...toolContext, operation })).toBe(false);
      }
      const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id }]);
      expect(preview.targetAttributionScope.target).toMatchObject({ id: target.id, goal: target.goal, status: 'pending_attribution' });
      const approvedCard = { id: f.card.id, title: f.card.title,
        projectName: f.card.projectName, responsibleAgentId: f.employee.id };
      expect(preview.targetAttributionScope.candidateCards).toContainEqual(approvedCard);
      const authorization = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: handoff.id,
        expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 3, allowArchiveExcerpts: false }]);

      const starting = f.executor.start(handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      await gate.started.promise;
      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic target inspection'; })());
      expect(f.store.getNativeTextAuthorization(handoff.id).modelRequests).toBe(1);

      const tool = agent.ctx.tools.get('workbench_manage_goal_workflow', agent);
      const exec = { agent, name: tool.name };
      expect(f.executor.allowsGovernanceToolExecution(exec)).toBe(true);
      expect(f.runtime.guards.every((guard) => guard(exec) !== false)).toBe(true);
      const operationAllowed = operation => f.product.authorizeNativeToolOperation({
        ...toolContext, operation,
        sessionId: request.sessionId, requestId: f.store.getHandoff(handoff.id).execution.requestId,
      });
      const updateScope = f.store.db.prepare(`UPDATE workbench_native_text_authorizations
        SET target_attribution_scope_digest=?,target_attribution_scope_json=? WHERE authorization_id=?`);
      updateScope.run(null, null, authorization.authorizationId);
      try {
        for (const operation of ['inspect-target', 'attribute-target', 'plan']) {
          expect(await operationAllowed(operation)).toBe(false);
        }
      } finally {
        updateScope.run(preview.targetAttributionScopeDigest, JSON.stringify(preview.targetAttributionScope), authorization.authorizationId);
      }
      expect(await operationAllowed('inspect-target')).toBe(true);
      expect(await operationAllowed('attribute-target')).toBe(true);
      expect(await operationAllowed('plan')).toBe(false);
      expect(await operationAllowed('submit-staffing-proposal')).toBe(false);
      const send = (args) => f.runtime.agentRegistry.withInitiator(agent, () => tool.execute(args, exec));
      const inspected = JSON.parse((await send({ operation: 'inspect-target', offset: 0, limit: 10 })).result);
      expect(inspected.target).toMatchObject({ id: target.id, goal: target.goal, revision: 0 });
      expect(inspected.cards).toContainEqual(approvedCard);
      expect(inspected.cards.every((card) => !Object.hasOwn(card, 'description'))).toBe(true);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic semantic attribution decision'; })());
      const attributed = JSON.parse((await send({ operation: 'attribute-target', attributionDecision: {
        kind: 'existing_card', cardId: f.card.id } })).result);
      expect(attributed).toMatchObject({ id: target.id, cardId: f.card.id });
      expect(f.store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id).revision).toBe(1);
      expect(await operationAllowed('plan')).toBe(false);
      await expect(send({ operation: 'attribute-target', attributionDecision: { kind: 'existing_card', cardId: f.card.id } }))
        .rejects.toThrow();
      expect(f.store.getUnassignedTarget(target.id)).toMatchObject({ cardId: f.card.id });
      expect(f.store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id).revision).toBe(1);

      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic attribution completed'; })());
      expect(f.store.getNativeTextAuthorization(handoff.id)).toMatchObject({
        authorizationId: authorization.authorizationId, modelRequests: 3, maxModelRequests: 3,
      });
      const beforeCompletion = f.store.getHandoff(handoff.id);
      expect(() => f.store.completeHandoffExecution(handoff.id, beforeCompletion.execution.sessionId,
        { summary: '归属分析不应写指标', metrics: [{}] }, beforeCompletion.execution.requestId))
        .toThrow('ceo-controlled-metrics-write-forbidden');
      gate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '合成归属已完成', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 30 && f.store.getHandoff(handoff.id).execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(handoff.id).execution).toMatchObject({ status: 'completed',
        result: { summary: '合成归属已完成', metrics: [] } });
    } finally {
      gate.release.resolve({ error: new Error('test cleanup') });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it.each(['create_card', 'question'])('applies a frozen Native attribution decision kind=%s', async (kind) => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 1 });
    try {
      const target = f.store.saveUnassignedTarget({ requestId: randomUUID(), goal: `合成目标：验证${kind}归属决策。` });
      const handoff = f.product.unassignedTargetHandoff.createAttributionHandoff(target.id);
      const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id }]);
      const authorization = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: handoff.id,
        expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 1, allowArchiveExcerpts: false }]);
      const starting = f.executor.start(handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic decision'; })());
      const tool = agent.ctx.tools.get('workbench_manage_goal_workflow', agent);
      const exec = { agent, name: tool.name };
      const send = (args) => f.runtime.agentRegistry.withInitiator(agent, () => tool.execute(args, exec));
      const decision = kind === 'create_card'
        ? { kind, title: '合成Native归属新卡', projectName: '合成项目', description: '仅限合成说明' }
        : { kind, question: '请Owner确认该目标的业务边界' };
      await send({ operation: 'attribute-target', attributionDecision: decision });

      const current = f.store.getUnassignedTarget(target.id);
      const revision = Number(f.store.db.prepare('SELECT revision FROM workbench_unassigned_targets WHERE id=?').get(target.id).revision);
      expect(revision).toBe(1);
      if (kind === 'create_card') {
        expect(current.cardId).toBeTruthy();
        expect(f.store.getCard(current.cardId)).toMatchObject({ title: '合成Native归属新卡', projectName: '合成项目' });
      } else {
        expect(current).toMatchObject({ cardId: null, attributionQuestion: '请Owner确认该目标的业务边界' });
      }
      expect(f.store.getNativeTextAuthorization(handoff.id)).toMatchObject({ authorizationId: authorization.authorizationId,
        modelRequests: 1, status: 'exhausted' });
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('rolls back a newly created card when the Native attribution grant is revoked before target CAS', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 2 });
    try {
      const target = f.store.saveUnassignedTarget({ requestId: randomUUID(), goal: '合成待归属目标：仅验证事务回滚。' });
      const handoff = f.product.unassignedTargetHandoff.createAttributionHandoff(target.id);
      const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id }]);
      const authorization = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: handoff.id,
        expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 2, allowArchiveExcerpts: false }]);

      const starting = f.executor.start(handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic attribution decision'; })());
      const tool = agent.ctx.tools.get('workbench_manage_goal_workflow', agent);
      const exec = { agent, name: tool.name };
      const send = (args) => f.runtime.agentRegistry.withInitiator(agent, () => tool.execute(args, exec));

      f.store.db.exec(`CREATE TRIGGER revoke_attribution_before_target_cas AFTER INSERT ON workbench_cards
        WHEN NEW.title='合成事务卡撤权测试'
        BEGIN UPDATE workbench_native_text_authorizations SET revoked_at='synthetic-revocation' WHERE handoff_id='${handoff.id}'; END`);
      await expect(send({ operation: 'attribute-target', attributionDecision: { kind: 'create_card',
        title: '合成事务卡撤权测试', projectName: '合成项目', description: 'synthetic rollback probe' } }))
        .rejects.toThrow('goal-target-attribution-authorization-stale');

      expect(f.store.getUnassignedTarget(target.id)).toMatchObject({ id: target.id, cardId: null });
      expect(f.store.db.prepare("SELECT COUNT(*) AS count FROM workbench_cards WHERE title='合成事务卡撤权测试'").get().count).toBe(0);
      expect(f.store.getNativeTextAuthorization(handoff.id)).toMatchObject({ authorizationId: authorization.authorizationId,
        status: 'active', revokedAt: null });

      f.store.db.exec('DROP TRIGGER revoke_attribution_before_target_cas');
      f.store.db.exec(`CREATE TRIGGER reject_attribution_target_cas BEFORE UPDATE ON workbench_unassigned_targets
        WHEN NEW.id='${target.id}' AND NEW.card_id IS NOT NULL
        BEGIN SELECT RAISE(ABORT,'synthetic-target-cas-rejected'); END`);
      await expect(send({ operation: 'attribute-target', attributionDecision: { kind: 'create_card',
        title: '合成事务卡CAS测试', projectName: '合成项目', description: 'synthetic rollback probe' } }))
        .rejects.toThrow('synthetic-target-cas-rejected');
      expect(f.store.getUnassignedTarget(target.id)).toMatchObject({ id: target.id, cardId: null });
      expect(f.store.db.prepare("SELECT COUNT(*) AS count FROM workbench_cards WHERE title='合成事务卡CAS测试'").get().count).toBe(0);
      expect(f.store.getNativeTextAuthorization(handoff.id)).toMatchObject({ authorizationId: authorization.authorizationId,
        status: 'active', revokedAt: null });
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('runs the global Archive Native tool through current model, task, and project-scoped event gates', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 2 });
    try {
      const projectName = 'AI一人公司';
      const location = await f.product.archiveWorkspace.getArchiveLocation();
      await f.store.updateAgent({ id: DEFAULT_ARCHIVE_AGENT_ID, archiveGrants: [{ path: `02-项目档案/${projectName}`,
        archiveBindingId: location.bindingId, operations: ['read'] }] });
      const card = f.store.saveCard({ title: '合成Native归档任务', projectName, responsibleAgentId: DEFAULT_ARCHIVE_AGENT_ID, description: 'synthetic source' });
      const pathInScope = `02-项目档案/${projectName}/任务资料.md`;
      fs.mkdirSync(path.join(f.archiveRoot, path.dirname(pathInScope)), { recursive: true });
      fs.writeFileSync(path.join(f.archiveRoot, ...pathInScope.split('/')), 'SYNTHETIC_ARCHIVE_PRIVATE_BODY', 'utf8');
      await f.product.archiveWorkspace.saveCardArchiveLink(card.id, pathInScope);
      const archiveTask = f.store.createHandoff({ requestId: randomUUID(), goal: '读取当前任务元数据', cardId: card.id, agentId: DEFAULT_ARCHIVE_AGENT_ID });
      const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: archiveTask.id }]);
      const authorization = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: archiveTask.id,
        expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 2, allowArchiveExcerpts: false }]);
      expect(authorization.employeeId).toBe(DEFAULT_ARCHIVE_AGENT_ID);

      const foreignCard = f.store.saveCard({ title: '合成异项目来源', projectName: '隔离项目', responsibleAgentId: DEFAULT_CEO_AGENT_ID, description: 'metadata only' });
      const foreignSource = f.store.createHandoff({ requestId: randomUUID(), goal: 'foreign metadata', cardId: foreignCard.id, agentId: DEFAULT_CEO_AGENT_ID });
      const insertEvent = (eventId, taskId, sessionId) => f.store.db.prepare(`INSERT INTO workbench_agent_session_governance_events
        (event_id,employee_id,task_id,session_id,request_id,event_type,event_seq,status,checkpoint_version,summary_digest,evidence_ref,created_at,updated_at)
        VALUES(?,?,?,?,?,'compaction/start',4,'required',0,?,?,?,?)`).run(eventId, DEFAULT_CEO_AGENT_ID, taskId, sessionId,
        `request-${eventId}`, 'a'.repeat(64), `synthetic:${eventId}`, new Date().toISOString(), new Date().toISOString());
      insertEvent('same-project-event', archiveTask.id, 'same-project-session');
      insertEvent('foreign-project-event', foreignSource.id, 'foreign-project-session');

      const starting = f.executor.start(archiveTask.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic native model dispatch'; })());
      expect(f.store.getNativeTextAuthorization(archiveTask.id).modelRequests).toBe(1);

      const tool = agent.ctx.tools.get('workbench_archive_governance', agent);
      const exec = { agent, name: tool.name };
      expect(f.executor.additionalAgentTools.some((item) => item.nativeTextAccess === true)).toBe(true);
      expect(f.executor.allowsGovernanceToolExecution(exec)).toBe(true);
      expect(f.runtime.guards.map((guard) => guard(exec))).toEqual([undefined]);
      const foreignAgent = f.runtime.makeAgent('foreign-native-session');
      expect(f.executor.allowsGovernanceToolExecution({ agent: foreignAgent, name: tool.name })).toBe(false);
      const send = (args) => f.runtime.agentRegistry.withInitiator(agent,
        () => tool.execute(args, exec)).then((result) => JSON.parse(result.result));
      const events = await send({ operation: 'scan-session-events', governanceStatus: 'required', limit: 10 });
      expect(events.events.map((event) => event.eventId)).toEqual(['same-project-event']);
      await expect(send({ operation: 'read-review-packet', proposalId: 'synthetic-no-body-grant' }))
        .rejects.toThrow('archive-governance-tool-operation-not-authorized');
      const handoff = f.store.getHandoff(archiveTask.id);
      await expect(f.product.authorizeNativeToolOperation({ toolName: 'workbench_archive_governance', operation: 'list-maintenance-dispatch',
        action: 'context-governance-archive-tool', handoffId: archiveTask.id, taskId: archiveTask.id, employeeId: DEFAULT_ARCHIVE_AGENT_ID,
        sessionId: handoff.execution.sessionId, requestId: 'wrong-request', nativeTextAccess: true })).resolves.toBe(false);
      await f.product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: archiveTask.id, authorizationId: authorization.authorizationId }]);
      await expect(send({ operation: 'scan-session-events', limit: 10 })).rejects.toThrow('archive-governance-tool-operation-not-authorized');
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 15000);

  it('denies Native Archive queue scans when the bound task has no project scope', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 1 });
    try {
      const card = f.store.saveCard({ title: '无项目范围的Native归档任务', responsibleAgentId: DEFAULT_ARCHIVE_AGENT_ID, description: 'synthetic source' });
      const handoff = f.store.createHandoff({ requestId: randomUUID(), goal: '检查禁止全局扫描', cardId: card.id, agentId: DEFAULT_ARCHIVE_AGENT_ID });
      const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id }]);
      await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: handoff.id,
        expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 1, allowArchiveExcerpts: false }]);
      const starting = f.executor.start(handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      const current = f.store.getHandoff(handoff.id);
      await expect(f.product.authorizeNativeToolOperation({ toolName: 'workbench_archive_governance', operation: 'scan-maintenance-queue',
        action: 'context-governance-archive-tool', handoffId: handoff.id, taskId: handoff.id, employeeId: DEFAULT_ARCHIVE_AGENT_ID,
        sessionId: current.execution.sessionId, requestId: current.execution.requestId, nativeTextAccess: true })).resolves.toBe(false);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      expect(agent.session.id).toBe(request.sessionId);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 15000);

  it('previews and reissues exhausted archive metadata scope for an Owner-approved interrupted continuation', async () => {
    const f = await fixture({ maxModelRequests: 1, allowArchiveExcerpts: true });
    try {
      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      f.sessionController.acceptPrompt(request.sessionId);
      await starting;
      projectPromptRequest(f, agent, request);
      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'final synthetic dispatch'; })());
      expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ status: 'exhausted', allowArchiveExcerpts: true });
      f.sessionController.appendEvents(request.sessionId, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }]);
      await f.executor.dispose();
      expect(f.store.getHandoff(f.handoff.id).execution.status).toBe('interrupted');
      const receiptsBefore = Number(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts').get().count);

      const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: f.handoff.id, forContinuation: true }]);
      expect(preview.archiveDocumentPreview.documents).toHaveLength(1);
      expect(preview.archiveDocumentPreview.documents[0].relativePath).toBe(linkedPath);
      expect(Number(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts').get().count)).toBe(receiptsBefore);
      const renewed = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: f.handoff.id,
        expectedPreviewDigest: preview.previewDigestWithArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 2, allowArchiveExcerpts: true, forContinuation: true }]);
      expect(renewed).toMatchObject({ status: 'active', allowArchiveExcerpts: true, modelRequests: 0 });
      expect(f.store.getHandoff(f.handoff.id).execution.status).toBe('interrupted');

      const checkpoint = f.product.contextGovernance.get(f.handoff.id);
      f.product.contextGovernance.saveCheckpoint({ handoffId: f.handoff.id, expectedVersion: checkpoint?.version ?? 0,
        stage: 'analysis', progress: '已读回普通Native续作检查点', blockers: [], nextStep: '继续剩余合成检查',
        evidenceRefs: ['synthetic://ordinary-native-renewal'], archiveDisposition: 'no-content-change' });
      const lifecycle = new SessionLifecycle({ store: f.store, sessionController: f.sessionController,
        agentRegistry: f.runtime.agentRegistry, contextGovernance: f.product.contextGovernance,
        authorizeHistoryRead: (args) => f.product.authorizeSessionHistoryRead(args) });
      const replacementExecutor = new HandoffExecutor({ store: f.store, sessionController: f.sessionController, cwd: f.stateDir,
        agentRegistry: f.runtime.agentRegistry, sessionTitle: f.runtime.sessionTitle, defineTool: (definition) => definition,
        createUserMessage: (message) => message, boundContextSummary: (summary) => summary,
        resolveExecutionModel: (...args) => f.product.resolveExecutionModel(...args), contextGovernance: f.product.contextGovernance,
        sessionLifecycle: lifecycle, additionalAgentTools: f.product.additionalAgentTools,
        authorizeNativeModelRoute: f.product.authorizeNativeModelRoute, loadTaskMemoryForPrompt: f.product.loadTaskMemoryForPrompt,
        authorizeNativeToolOperation: f.product.authorizeNativeToolOperation, authorizeNativeTaskRequest: f.authorizeNativeTaskRequest,
        getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true,
          nativeAuthorizationReady: f.scheduler.isNativeAuthorizationReady(), requestIdentityReady: true }) });
      f.product.attachExecutor(replacementExecutor);
      try {
        const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
        const approved = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
          expectedEvidence: buildTaskContinuationEvidence(inspected.review), confirmOriginalResultReviewed: false }]);
        expect(approved.status).toBe('approved');
      const continued = f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
        const next = await waitForMatchingPrompt(f, continued, (entry) => entry.request.requestId !== request.requestId);
        f.sessionController.acceptPrompt(next.request.sessionId);
        expect(await continued).toMatchObject({ status: 'started', receiptId: approved.receiptId });
        const continuationRoute = await f.runtime.request(next.agent, 2);
        await f.runtime.stream(next.agent, continuationRoute, () => (async function* () { yield 'synthetic ordinary continuation'; })());
        expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ authorizationId: renewed.authorizationId,
          status: 'active', modelRequests: 1, maxModelRequests: 2 });
      } finally { await replacementExecutor.dispose(); }
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it.each([false, true])('continues a reviewed interrupted task through Owner actions and the real executor, renewed new choice=%s', async (renewChoice) => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    let replacementExecutor;
    try {
      if (renewChoice) await f.product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: f.handoff.id, mode: 'new' }]);
      const firstStart = f.executor.start(f.handoff.id);
      const first = await waitForPrompt(f, firstStart);
      f.sessionController.acceptPrompt(first.request.sessionId);
      expect((await firstStart).execution.status).toBe('running');
      f.sessionController.appendEvents(first.request.sessionId, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }]);
      await f.executor.dispose();
      expect(f.store.getHandoff(f.handoff.id).execution.status).toBe('interrupted');
      const checkpoint = f.product.contextGovernance.get(f.handoff.id);
      f.product.contextGovernance.saveCheckpoint({ handoffId: f.handoff.id, expectedVersion: checkpoint?.version ?? 0,
        stage: 'analysis', progress: '已完成原始核对步骤', blockers: [], nextStep: '从剩余验证步骤继续',
        evidenceRefs: ['synthetic://continuation-evidence'], archiveDisposition: 'no-content-change' });
      if (renewChoice) {
        const choice = f.store.getManagedSessionExecutionChoice(f.handoff.id);
        await f.product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: f.handoff.id, authorizationId: f.grant.authorizationId }]);
        const preview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: f.handoff.id, forContinuation: true }]);
        const renewed = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: f.handoff.id, forContinuation: true,
          expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 50_000,
          maxModelRequests: 3, allowArchiveExcerpts: false }]);
        expect(f.store.getManagedSessionExecutionChoice(f.handoff.id)).toEqual({ ...choice, nativeAuthorizationId: renewed.authorizationId });
      }

      const lifecycle = new SessionLifecycle({ store: f.store, sessionController: f.sessionController,
        agentRegistry: f.runtime.agentRegistry, contextGovernance: f.product.contextGovernance,
        authorizeHistoryRead: (args) => f.product.authorizeSessionHistoryRead(args) });
      replacementExecutor = new HandoffExecutor({ store: f.store, sessionController: f.sessionController, cwd: f.stateDir,
        agentRegistry: f.runtime.agentRegistry, sessionTitle: f.runtime.sessionTitle, defineTool: (definition) => definition,
        createUserMessage: (message) => message, boundContextSummary: (summary) => summary,
        resolveExecutionModel: (...args) => f.product.resolveExecutionModel(...args), contextGovernance: f.product.contextGovernance,
        sessionLifecycle: lifecycle, additionalAgentTools: f.product.additionalAgentTools,
        authorizeNativeModelRoute: f.product.authorizeNativeModelRoute, loadTaskMemoryForPrompt: f.product.loadTaskMemoryForPrompt,
        authorizeNativeToolOperation: f.product.authorizeNativeToolOperation, authorizeNativeTaskRequest: f.authorizeNativeTaskRequest,
        getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true,
          nativeAuthorizationReady: f.scheduler.isNativeAuthorizationReady(), requestIdentityReady: true }) });
      f.product.attachExecutor(replacementExecutor);

      const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
      expect(inspected.status).toBe('reviewable');
      const approved = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
        expectedEvidence: buildTaskContinuationEvidence(inspected.review), confirmOriginalResultReviewed: false }]);
      expect(approved.status).toBe('approved');
      const continued = f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
      const next = await waitForMatchingPrompt(f, continued, (entry) => entry.request.requestId !== first.request.requestId);
      expect(next.request.sessionId).toBe(first.request.sessionId);
      expect(next.request.requestId).not.toBe(first.request.requestId);
      expect(next.request.content[0].text).toContain('同一正式任务的当前 DSH 会话');
      expect(next.request.content[0].text).toContain('已完成进度：已完成原始核对步骤');
      expect(next.request.content[0].text).toContain('下一步：从剩余验证步骤继续');
      expect(next.request.content[0].text).not.toContain(first.request.content[0].text);
      f.sessionController.acceptPrompt(next.request.sessionId);
      expect(await continued).toMatchObject({ status: 'started', receiptId: approved.receiptId });
      expect(f.sessionController.prompts).toHaveLength(2);
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'running',
        sessionId: first.request.sessionId, requestId: next.request.requestId });
      expect(f.store.db.prepare('SELECT status,target_session_id,target_request_id FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
        .get(approved.receiptId)).toMatchObject({ status: 'started', target_session_id: first.request.sessionId,
          target_request_id: next.request.requestId });
    } finally {
      f.sessionController.acceptPrompt();
      await replacementExecutor?.dispose();
      await f.executor.dispose();
      await f.scheduler.dispose();
      await f.toolGate.dispose();
      await f.product.close();
    }
  });

  it('governs cold-registry continuation onto a new Native session with real packet verification', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    let replacementExecutor;
    try {
      const firstStart = f.executor.start(f.handoff.id);
      const first = await waitForPrompt(f, firstStart);
      f.sessionController.acceptPrompt(first.request.sessionId);
      await firstStart;
      f.sessionController.appendEvents(first.request.sessionId, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }]);
      await f.executor.dispose();
      expect(f.store.getHandoff(f.handoff.id).execution.status).toBe('interrupted');
      const checkpoint = f.product.contextGovernance.get(f.handoff.id);
      f.product.contextGovernance.saveCheckpoint({ handoffId: f.handoff.id, expectedVersion: checkpoint?.version ?? 0,
        stage: 'analysis', progress: 'cold path checkpoint confirmed', blockers: [], nextStep: 'continue remaining validation',
        evidenceRefs: ['synthetic://cold-continuation'], archiveDisposition: 'no-content-change' });

      const sourceSessionId = first.request.sessionId;
      expect(f.runtime.agentRegistry.get(sourceSessionId)).toBeTruthy();
      f.runtime.agents.delete(sourceSessionId);
      expect(f.runtime.agentRegistry.get(sourceSessionId)).toBeUndefined();
      const promptQueueStates = [];
      const markPromptIntent = f.store.markHandoffPromptIntent.bind(f.store);
      f.store.markHandoffPromptIntent = (...args) => {
        promptQueueStates.push(f.store.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(f.handoff.id)?.state);
        return markPromptIntent(...args);
      };
      const lifecycle = new SessionLifecycle({ store: f.store, sessionController: f.sessionController,
        agentRegistry: f.runtime.agentRegistry, contextGovernance: f.product.contextGovernance,
        authorizeHistoryRead: (args) => f.product.authorizeSessionHistoryRead(args) });
      replacementExecutor = new HandoffExecutor({ store: f.store, sessionController: f.sessionController, cwd: f.stateDir,
        agentRegistry: f.runtime.agentRegistry, sessionTitle: f.runtime.sessionTitle, defineTool: (definition) => definition,
        createUserMessage: (message) => message, boundContextSummary: (summary) => summary,
        resolveExecutionModel: (...args) => f.product.resolveExecutionModel(...args), contextGovernance: f.product.contextGovernance,
        sessionLifecycle: lifecycle, additionalAgentTools: f.product.additionalAgentTools,
        authorizeNativeModelRoute: f.product.authorizeNativeModelRoute, loadTaskMemoryForPrompt: f.product.loadTaskMemoryForPrompt,
        authorizeNativeToolOperation: f.product.authorizeNativeToolOperation, authorizeNativeTaskRequest: f.authorizeNativeTaskRequest,
        getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true,
          nativeAuthorizationReady: f.scheduler.isNativeAuthorizationReady(), requestIdentityReady: true }) });
      f.product.attachExecutor(replacementExecutor);

      const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
      expect(inspected.status).toBe('reviewable');
      const approved = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
        expectedEvidence: buildTaskContinuationEvidence(inspected.review), confirmOriginalResultReviewed: false }]);
      expect(approved.status).toBe('approved');
      const continued = f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
      const promptOrResult = await Promise.race([
        f.sessionController.waitForPrompt((entry) => entry.request.requestId !== first.request.requestId).then((entry) => ({ kind: 'prompt', entry })),
        continued.then((result) => ({ kind: 'result', result })),
      ]);
      if (promptOrResult.kind !== 'prompt') throw new Error(`continuation-finished-without-new-prompt:${JSON.stringify(promptOrResult.result)};requests=${JSON.stringify(f.sessionController.prompts.map((item) => item.requestId))};promptQueueStates=${JSON.stringify(promptQueueStates)}`);
      const next = promptOrResult.entry;
      expect(next.request.sessionId).not.toBe(sourceSessionId);
      expect(next.request.requestId).not.toBe(first.request.requestId);
      expect(next.request.content[0].text).toContain('已完成进度：cold path checkpoint confirmed');
      expect(next.request.content[0].text).toContain('下一步：continue remaining validation');
      expect(next.request.content[0].text).not.toContain(first.request.content[0].text);
      f.sessionController.acceptPrompt(next.request.sessionId);
      expect(await continued).toMatchObject({ status: 'started', receiptId: approved.receiptId });
      expect(f.sessionController.prompts).toHaveLength(2);
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'running', sessionId: next.request.sessionId,
        requestId: next.request.requestId });
      expect(f.runtime.agentRegistry.get(next.request.sessionId)).toBeTruthy();
    } finally {
      f.sessionController.acceptPrompt();
      await replacementExecutor?.dispose();
      await f.executor.dispose();
      await f.scheduler.dispose();
      await f.toolGate.dispose();
      await f.product.close();
    }
  });

  it.each(['late completion frame', 'late stream error'])('ignores an old watch %s after a same-session continuation binds a new request', async (lateOutcome) => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    const gate = { started: deferred(), release: deferred() };
    f.sessionController.setFirstFollowGate(gate);
    try {
      const firstStart = f.executor.start(f.handoff.id);
      const first = await waitForPrompt(f, firstStart);
      f.sessionController.acceptPrompt(first.request.sessionId);
      await firstStart;
      await gate.started.promise;
      f.sessionController.appendEvents(first.request.sessionId, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }]);
      f.store.failHandoffExecution(f.handoff.id, 'synthetic observed interruption while prior watch is delayed', 'interrupted');
      const checkpoint = f.product.contextGovernance.get(f.handoff.id);
      f.product.contextGovernance.saveCheckpoint({ handoffId: f.handoff.id, expectedVersion: checkpoint?.version ?? 0,
        stage: 'analysis', progress: 'old watch race checkpoint', blockers: [], nextStep: 'continue remaining validation',
        evidenceRefs: ['synthetic://old-watch-race'], archiveDisposition: 'no-content-change' });

      const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
      expect(inspected.status).toBe('reviewable');
      const approved = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
        expectedEvidence: buildTaskContinuationEvidence(inspected.review), confirmOriginalResultReviewed: false }]);
      const continued = f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
      const promptOrResult = await Promise.race([
        f.sessionController.waitForPrompt((entry) => entry.request.requestId !== first.request.requestId).then((entry) => ({ kind: 'prompt', entry })),
        continued.then((result) => ({ kind: 'result', result })),
      ]);
      if (promptOrResult.kind !== 'prompt') throw new Error(`continuation-finished-without-new-prompt:${JSON.stringify(promptOrResult.result)};requests=${JSON.stringify(f.sessionController.prompts.map((item) => item.requestId))}`);
      const next = promptOrResult.entry;
      f.sessionController.acceptPrompt(next.request.sessionId);
      await continued;
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'running',
        sessionId: next.request.sessionId, requestId: next.request.requestId, result: null });

      if (lateOutcome === 'late completion frame') {
        gate.release.resolve({ frames: [
          { type: 'event', event: { seq: 4, type: 'assistant/message',
            data: { turn: 1, message: { content: [{ type: 'text', text: '{"version":1,"summary":"stale old result","metrics":[]}' }] } } } },
          { type: 'event', event: { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
        ] });
      } else {
        gate.release.resolve({ error: new Error('synthetic delayed old-watch transport error') });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'running',
        sessionId: next.request.sessionId, requestId: next.request.requestId, result: null });
      expect(f.store.getHandoff(f.handoff.id).execution.result).toBeNull();
      expect(f.sessionController.prompts).toHaveLength(2);
    } finally {
      gate.release.resolve({ error: new Error('test cleanup') });
      f.sessionController.acceptPrompt();
      await f.executor.dispose();
      await f.scheduler.dispose();
      await f.toolGate.dispose();
      await f.product.close();
    }
  });

  it.each([{ name: 'late accepted response', accepted: true }, { name: 'late rejected response', accepted: false },
    { name: 'late transport rejection', reject: true }])(
    'isolates a delayed old Native prompt %s after a same-session continuation binds a new request', async ({ name, accepted, reject }) => {
      const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
      const gate = { started: deferred(), release: deferred() };
      f.sessionController.setFirstFollowGate(gate);
      const oldAdmission = deferred();
      const originalPrompt = f.sessionController.prompt.bind(f.sessionController);
      let promptCalls = 0;
      f.sessionController.prompt = (request, signal) => {
        promptCalls += 1;
        const underlying = originalPrompt(request, signal);
        return promptCalls === 1 ? oldAdmission.promise : underlying;
      };
      let newRequestId = null;
      try {
        const firstStart = f.executor.start(f.handoff.id);
        const first = await waitForPrompt(f, firstStart);
        await gate.started.promise;
        f.sessionController.acceptPrompt(first.request.sessionId);
        f.sessionController.appendEvents(first.request.sessionId, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }]);
        f.store.failHandoffExecution(f.handoff.id, 'synthetic timeout while admission response remained pending', 'interrupted');
        const checkpoint = f.product.contextGovernance.get(f.handoff.id);
        f.product.contextGovernance.saveCheckpoint({ handoffId: f.handoff.id, expectedVersion: checkpoint?.version ?? 0,
          stage: 'analysis', progress: 'admission race checkpoint', blockers: [], nextStep: 'continue after Owner review',
          evidenceRefs: ['synthetic://late-admission'], archiveDisposition: 'no-content-change' });

        const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
        expect(inspected).toMatchObject({ status: 'reviewable', review: { terminalReason: 'aborted' } });
        const approved = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
          expectedEvidence: buildTaskContinuationEvidence(inspected.review), confirmOriginalResultReviewed: false }]);
        expect(approved.status).toBe('approved');
      const continued = f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
        const next = await f.sessionController.waitForPrompt((entry) => entry.request.requestId !== first.request.requestId);
        newRequestId = next.request.requestId;
        f.sessionController.acceptPrompt(next.request.sessionId);
        expect(await continued).toMatchObject({ status: 'started', receiptId: approved.receiptId });
        expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'running',
          sessionId: next.request.sessionId, requestId: newRequestId, result: null });
        expect(f.executor.watches.get(f.handoff.id)?.requestId).toBe(newRequestId);

        if (reject) oldAdmission.reject(new Error('synthetic late prompt transport rejection'));
        else oldAdmission.resolve({ accepted });
        const oldResult = await Promise.race([firstStart,
          new Promise((_, reject) => setTimeout(() => reject(new Error(`old-start-response-did-not-settle:${name}`)), 250))]);
        expect(oldResult.execution).toMatchObject({ status: 'running', sessionId: next.request.sessionId,
          requestId: newRequestId, result: null });
        expect(f.executor.watches.get(f.handoff.id)?.requestId).toBe(newRequestId);
        expect(f.sessionController.prompts.map((request) => request.requestId)).toEqual([first.request.requestId, newRequestId]);
      } finally {
        oldAdmission.resolve({ accepted: true });
        gate.release.resolve({ frames: [{ type: 'event', event: { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } } }] });
        f.sessionController.acceptPrompt();
        await f.executor.dispose();
        await f.scheduler.dispose();
        await f.toolGate.dispose();
        await f.product.close();
      }
    });

  it('revalidates Native revocation after Owner approval and sends no continuation prompt', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    let replacementExecutor;
    try {
      const firstStart = f.executor.start(f.handoff.id);
      const first = await waitForPrompt(f, firstStart);
      f.sessionController.acceptPrompt(first.request.sessionId);
      await firstStart;
      f.sessionController.appendEvents(first.request.sessionId, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }]);
      await f.executor.dispose();
      const checkpoint = f.product.contextGovernance.get(f.handoff.id);
      f.product.contextGovernance.saveCheckpoint({ handoffId: f.handoff.id, expectedVersion: checkpoint?.version ?? 0,
        stage: 'analysis', progress: 'synthetic checked', blockers: [], nextStep: 'continue safely',
        evidenceRefs: ['synthetic://revocation'], archiveDisposition: 'no-content-change' });
      const lifecycle = new SessionLifecycle({ store: f.store, sessionController: f.sessionController,
        agentRegistry: f.runtime.agentRegistry, contextGovernance: f.product.contextGovernance,
        authorizeHistoryRead: (args) => f.product.authorizeSessionHistoryRead(args) });
      replacementExecutor = new HandoffExecutor({ store: f.store, sessionController: f.sessionController, cwd: f.stateDir,
        agentRegistry: f.runtime.agentRegistry, sessionTitle: f.runtime.sessionTitle, defineTool: (definition) => definition,
        createUserMessage: (message) => message, boundContextSummary: (summary) => summary,
        resolveExecutionModel: (...args) => f.product.resolveExecutionModel(...args), contextGovernance: f.product.contextGovernance,
        sessionLifecycle: lifecycle, additionalAgentTools: f.product.additionalAgentTools,
        authorizeNativeModelRoute: f.product.authorizeNativeModelRoute, loadTaskMemoryForPrompt: f.product.loadTaskMemoryForPrompt,
        authorizeNativeToolOperation: f.product.authorizeNativeToolOperation, authorizeNativeTaskRequest: f.authorizeNativeTaskRequest,
        getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true,
          nativeAuthorizationReady: f.scheduler.isNativeAuthorizationReady(), requestIdentityReady: true }) });
      f.product.attachExecutor(replacementExecutor);
      const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
      const approved = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
        expectedEvidence: buildTaskContinuationEvidence(inspected.review), confirmOriginalResultReviewed: false }]);
      await f.product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: f.handoff.id,
        authorizationId: f.grant.authorizationId }]);
      const result = await f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
      expect(result.status).toBe('blocked');
      expect(result.blockedReason).toMatch(/authorization/);
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.store.getHandoff(f.handoff.id).execution.status).toBe('interrupted');
    } finally {
      f.sessionController.acceptPrompt();
      await replacementExecutor?.dispose();
      await f.executor.dispose();
      await f.scheduler.dispose();
      await f.toolGate.dispose();
      await f.product.close();
    }
  });

  it('reconciles a late completed Native result and refuses to issue a second prompt', async () => {
    const f = await fixture({ allowArchiveExcerpts: false });
    try {
      const firstStart = f.executor.start(f.handoff.id);
      const first = await waitForPrompt(f, firstStart);
      f.sessionController.acceptPrompt(first.request.sessionId);
      await firstStart;
      await f.executor.dispose();
      f.sessionController.appendEvents(first.request.sessionId, [
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: 'late synthetic result', metrics: [] }) }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ]);
      const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
      expect(inspected).toMatchObject({ status: 'original_result_found', originalResult: {
        handoffId: f.handoff.id, result: { summary: 'late synthetic result', metrics: [] } } });
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'completed', result: { summary: 'late synthetic result' } });
      const receipt = f.store.db.prepare('SELECT * FROM workbench_owner_task_continuation_result_receipts WHERE handoff_id=?').get(f.handoff.id);
      expect(receipt).toMatchObject({ request_id: first.request.requestId, session_id: first.request.sessionId,
        source_evidence_digest: expect.stringMatching(/^[a-f0-9]{64}$/), original_turn_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        result_digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(JSON.stringify(receipt)).not.toContain('late synthetic result');
      expect(await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]))
        .toMatchObject({ status: 'original_result_found', originalResult: { receiptId: receipt.receipt_id } });
      expect(f.sessionController.prompts).toHaveLength(1);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose();
      await f.scheduler.dispose();
      await f.toolGate.dispose();
      await f.product.close();
    }
  });

  it('captures an already completed structured result when no Owner receipt exists yet', async () => {
    const f = await fixture({ allowArchiveExcerpts: false });
    try {
      const starting = f.executor.start(f.handoff.id);
      const first = await waitForPrompt(f, starting);
      f.sessionController.acceptPrompt(first.request.sessionId);
      await starting;
      const result = { summary: 'synthetic completed before review', metrics: [] };
      f.sessionController.appendEvents(first.request.sessionId, [
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, ...result }) }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ]);
      const completed = f.store.completeHandoffExecution(f.handoff.id, first.request.sessionId,
        result, first.request.requestId);
      expect(completed.execution).toMatchObject({ status: 'completed', result: { summary: result.summary } });
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_owner_task_continuation_result_receipts WHERE handoff_id=?')
        .get(f.handoff.id).count).toBe(0);

      const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
      expect(inspected.status, JSON.stringify(inspected)).toBe('original_result_found');
      expect(inspected).toMatchObject({ status: 'original_result_found', originalResult: {
        handoffId: f.handoff.id, result: { summary: result.summary, metrics: [] },
      } });
      const receipt = f.store.db.prepare('SELECT * FROM workbench_owner_task_continuation_result_receipts WHERE handoff_id=?')
        .get(f.handoff.id);
      expect(receipt).toMatchObject({ request_id: first.request.requestId, session_id: first.request.sessionId,
        result_digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(JSON.stringify(receipt)).not.toContain(result.summary);
      expect(f.sessionController.prompts).toHaveLength(1);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it.each(['continue', 'continue-governed-cold', 'continue-governed-cold-archive', 'continue-governed-cold-twice',
    'continue-governed-cold-twice-cold',
    'continue-governed-cold-revoked', 'continue-governed-cold-settings-drift', 'continue-governed-cold-settings-invalid',
    'capture-original', 'capture-completed'])('recovers a reviewed managed-session lease with mode=%s', async (recoveryMode) => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    const governedCold = recoveryMode.startsWith('continue-governed-cold');
    const governedColdArchive = recoveryMode === 'continue-governed-cold-archive';
    const governedColdTwice = recoveryMode === 'continue-governed-cold-twice';
    const governedColdTwiceCold = recoveryMode === 'continue-governed-cold-twice-cold';
    const governedColdRevoked = recoveryMode === 'continue-governed-cold-revoked';
    const governedChoiceDrift = ['continue-governed-cold-settings-drift', 'continue-governed-cold-settings-invalid'].includes(recoveryMode);
    const capturesResult = !['continue', 'continue-governed-cold', 'continue-governed-cold-archive',
      'continue-governed-cold-twice', 'continue-governed-cold-revoked', 'continue-governed-cold-settings-drift',
      'continue-governed-cold-settings-invalid'].includes(recoveryMode);
    const originalResult = { version: 1, summary: 'synthetic original result recovered', metrics: [] };
    const originalText = capturesResult ? JSON.stringify(originalResult) : 'synthetic partial original answer';
    const terminalReason = capturesResult ? 'completed' : 'aborted';
    const source = f.store.createHandoff({ requestId: randomUUID(), goal: 'synthetic completed source task',
      cardId: f.card.id, agentId: f.employee.id });
    const sourcePreview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: source.id }]);
    const sourceGrant = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: source.id,
      expectedPreviewDigest: sourcePreview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
      maxModelRequests: 2, allowArchiveExcerpts: false }]);
    let sourceGate = null;
    let interruptedGate = null;
    let continuationGate = null;
    let secondContinuationGate = null;
    sourceGate = { started: deferred(), release: deferred() };
    f.sessionController.setNextFollowGate(sourceGate);
    let sourceStart;
    let interruptedStart;
    const originalAuthorization = f.grant;
    try {
      sourceStart = f.executor.start(source.id);
      const sourceEntry = await waitForPrompt(f, sourceStart);
      projectPromptRequest(f, sourceEntry.agent, sourceEntry.request);
      const sessionId = sourceEntry.request.sessionId;
      f.sessionController.acceptPrompt(sourceEntry.request.sessionId);
      await sourceGate.started.promise;
      const sourceRoute = await f.runtime.request(sourceEntry.agent, 1);
      await f.runtime.stream(sourceEntry.agent, sourceRoute, () => (async function* () { yield 'synthetic source chunk'; })());
      const sourceResultText = JSON.stringify({ version: 1, summary: 'synthetic source result', metrics: [] });
      const sourceCompletionEvents = [
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: sourceResultText }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ];
      f.sessionController.appendEvents(sessionId, sourceCompletionEvents);
      sourceGate.release.resolve({ frames: sourceCompletionEvents.map((event, index) => ({ type: 'event', event: {
        ...event, seq: index + 3 } })) });
      for (let attempt = 0; attempt < 50 && f.store.getHandoff(source.id).execution.status !== 'completed'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(source.id).execution.status).toBe('completed');
      expect(f.store.getNativeTextAuthorization(source.id).authorizationId).toBe(sourceGrant.authorizationId);

      const sourceEvents = [
        { type: 'session/open', seq: 0, data: {} },
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: sourceEntry.request.requestId }, content: sourceEntry.request.content } },
        { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: sourceResultText }] } } },
        { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
      ];
      const sourceHistory = sourceEvents.reduce((state, event) => managedSessionHistoryProjection.apply(state, event),
        managedSessionHistoryProjection.init({ id: sessionId, isSeeded: false }, 0));
      managedSessionHistories.set(sessionId, sourceHistory);
      const reusePreview = await f.product.invokeOwnerAction('previewManagedSessionReuse', [{ handoffId: f.handoff.id, sessionId }]);
      const historyGrant = await f.product.invokeOwnerAction('issueManagedSessionHistoryGrant', [{ handoffId: f.handoff.id,
        sessionId, expiresAt: originalAuthorization.expiresAt - 1000, expectedPreviewDigest: reusePreview.previewDigest }]);
      const reserved = await f.product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ mode: 'reuse', handoffId: f.handoff.id,
        sessionId, grantId: historyGrant.grantId }]);
      expect(reserved.status).toBe('reserved');
      const originalHistoryGrant = f.store.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(historyGrant.grantId);

      interruptedGate = { started: deferred(), release: deferred() };
      f.sessionController.setNextFollowGate(interruptedGate);
      interruptedStart = f.executor.start(f.handoff.id);
      const original = await waitForMatchingPrompt(f, interruptedStart, (item) => item.request.requestId !== sourceEntry.request.requestId);
      expect(original.request.sessionId).toBe(sessionId);
      f.sessionController.acceptPrompt(sessionId);
      await interruptedGate.started.promise;
      f.sessionController.appendEvents(sessionId, [
        { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: originalText }] } } },
        { type: 'turn/end', data: { turn: 2, reason: { kind: terminalReason } } },
      ]);
      if (recoveryMode === 'capture-completed') {
        f.store.completeHandoffExecution(f.handoff.id, sessionId, { summary: originalResult.summary, metrics: [] }, original.request.requestId);
      } else f.store.failHandoffExecution(f.handoff.id, 'synthetic observed interruption after terminal DSH event', 'interrupted');
      const originalEvents = [
        { type: 'turn/start', seq: 5, data: { turn: 2 } },
        { type: 'user/message', seq: 6, data: { source: { kind: 'user', rpcId: original.request.requestId }, content: original.request.content } },
        { type: 'assistant/message', seq: 7, data: { turn: 2, message: { content: [{ type: 'text', text: originalText }] } } },
        { type: 'turn/end', seq: 8, data: { turn: 2, reason: { kind: terminalReason } } },
      ];
      const originalHistory = originalEvents.reduce((state, event) => managedSessionHistoryProjection.apply(state, event), sourceHistory);
      managedSessionHistories.set(sessionId, originalHistory);
      for (let attempt = 0; attempt < 50 && f.store.getHandoff(f.handoff.id).execution.status !== 'interrupted'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const originalStatus = recoveryMode === 'capture-completed' ? 'completed' : 'interrupted';
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: originalStatus });
      const checkpoint = f.product.contextGovernance.get(f.handoff.id);
      f.product.contextGovernance.saveCheckpoint({ handoffId: f.handoff.id, expectedVersion: checkpoint?.version ?? 0,
        stage: 'analysis', progress: '已核对原受管会话的合成中断证据', blockers: [], nextStep: '从已确认的剩余步骤继续',
        evidenceRefs: ['synthetic://managed-session-continuation'], archiveDisposition: 'no-content-change' });
      const unknown = f.store.getManagedSessionReuseForHandoff(f.handoff.id);
      expect(unknown).toMatchObject({ status: recoveryMode === 'capture-completed' ? 'completed' : 'unknown', sourceSessionId: sessionId,
        targetNativeAuthorizationId: originalAuthorization.authorizationId, grantId: historyGrant.grantId });
      const oldChoice = f.store.getManagedSessionExecutionChoice(f.handoff.id);
      await f.product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: f.handoff.id,
        authorizationId: originalAuthorization.authorizationId }]);

      const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
      if (capturesResult) {
        expect(inspected).toMatchObject({ status: 'original_result_found', originalResult: { result: originalResult } });
        const receipt = f.store.db.prepare('SELECT * FROM workbench_owner_task_continuation_result_receipts WHERE handoff_id=?').get(f.handoff.id);
        const saved = f.store.getHandoff(f.handoff.id);
        expect(receipt.result_digest).toBe(createHash('sha256').update(JSON.stringify(saved.execution.result)).digest('hex'));
        expect(JSON.stringify(receipt)).not.toContain(originalResult.summary);
        expect(saved.execution.status).toBe('completed');
        expect(f.store.getManagedSessionReuseForHandoff(f.handoff.id).status).toBe('completed');
        expect(await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }])).toEqual(inspected);
        expect(f.sessionController.prompts).toHaveLength(2);
        expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_managed_session_history_grants WHERE target_handoff_id=?').get(f.handoff.id).count).toBe(1);
        expect(f.store.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(historyGrant.grantId)).toEqual(originalHistoryGrant);
        return;
      }
      expect(inspected, JSON.stringify(inspected)).toMatchObject({ status: 'reviewable', review: { sessionId, requestId: original.request.requestId,
        terminalReason: 'aborted', originalTurnText: 'synthetic partial original answer' } });
      if (governedCold) {
        f.runtime.agents.delete(sessionId);
        managedSessionHistories.delete(sessionId);
      }
      const sessionMode = governedCold ? 'governed-new-session' : 'same-session';
      const nativePreview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: f.handoff.id,
        forContinuation: true, continuationSessionMode: sessionMode }]);
      expect(nativePreview.managedSessionRecovery).toMatchObject({ ...(governedCold ? { sessionMode: 'governed-new-session' } : {}), assignmentId: unknown.assignmentId,
        previousGrantId: historyGrant.grantId, previousNativeAuthorizationId: originalAuthorization.authorizationId,
        recoverySource: { requestId: original.request.requestId, originalTurnDigest: inspected.review.originalTurnDigest } });
      const replacement = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: f.handoff.id,
        expectedPreviewDigest: governedColdArchive ? nativePreview.previewDigestWithArchive : nativePreview.previewDigestWithoutArchive,
        expectedManagedSessionRecoveryDigest: nativePreview.managedSessionRecoveryDigest,
        expiresAt: Date.now() + 50_000, maxModelRequests: 2, allowArchiveExcerpts: governedColdArchive, forContinuation: true,
        continuationSessionMode: sessionMode }]);
      const nextHistoryGrant = governedCold ? null : f.store.db.prepare(`SELECT * FROM workbench_managed_session_history_grants
        WHERE target_handoff_id=? AND target_native_authorization_id=?`).get(f.handoff.id, replacement.authorizationId);
      if (governedCold) {
        expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_managed_session_history_grants WHERE target_handoff_id=?')
          .get(f.handoff.id).count).toBe(1);
        expect(f.store.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(historyGrant.grantId)).toEqual(originalHistoryGrant);
      } else {
        expect(nextHistoryGrant).toMatchObject({ recovery_source_json: expect.any(String), revoked_at: null });
        expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_managed_session_history_grants WHERE target_handoff_id=?')
          .get(f.handoff.id).count).toBe(2);
      }
      expect(f.store.getManagedSessionReuseForHandoff(f.handoff.id)).toMatchObject({ status: 'unknown',
        grantId: historyGrant.grantId, targetNativeAuthorizationId: originalAuthorization.authorizationId });

      const reviewed = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
      const expectedEvidence = buildTaskContinuationEvidence(reviewed.review);
      if (governedCold) {
        const createdBeforeDefaultApproval = f.sessionController.createCount;
        const receiptsBeforeDefaultApproval = f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_owner_task_continuation_receipts WHERE handoff_id=?')
          .get(f.handoff.id).count;
        const defaultApproval = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
          expectedEvidence, confirmOriginalResultReviewed: true }]);
        expect(defaultApproval.status).toBe('blocked');
        expect(f.sessionController.createCount).toBe(createdBeforeDefaultApproval);
        expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_owner_task_continuation_receipts WHERE handoff_id=?')
          .get(f.handoff.id).count).toBe(receiptsBeforeDefaultApproval);
      }
      const approved = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
        expectedEvidence, confirmOriginalResultReviewed: true,
        continuationSessionMode: sessionMode }]);
      expect(approved.status).toBe('approved');
      expect(f.store.getManagedSessionReuseForHandoff(f.handoff.id).status).toBe('unknown');
      if (governedChoiceDrift) {
        const originalReserve = f.store.reserveOwnerTaskContinuation;
        const originalGetChoice = f.store.getManagedSessionExecutionChoice;
        let reserveCalls = 0;
        // Drift only at the trusted reservation boundary, after Owner evidence validation.
        f.store.reserveOwnerTaskContinuation = function (input) {
          reserveCalls += 1;
          this.getManagedSessionExecutionChoice = function (id) {
            const choice = originalGetChoice.call(this, id);
            if (id !== f.handoff.id || !choice) return choice;
            return recoveryMode === 'continue-governed-cold-settings-drift'
              ? { ...choice, nativeSessionSettings: { workspaceId: 'synthetic-unapproved-workspace' } }
              : { ...choice, nativeSessionSettingsInvalid: true };
          };
          try { return originalReserve.call(this, input); }
          finally { this.getManagedSessionExecutionChoice = originalGetChoice; }
        };
        const creates = f.sessionController.createCount;
        const prompts = f.sessionController.prompts.length;
        try {
          const launch = await f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
          expect(reserveCalls).toBe(1);
          expect(launch).toMatchObject({ status: 'blocked', blockedReason: 'managed-session-governed-recovery-binding-stale' });
          expect(launch.outcomeUnknown).not.toBe(true);
          expect(f.sessionController.createCount).toBe(creates);
          expect(f.sessionController.prompts).toHaveLength(prompts);
          expect(f.store.getHandoff(f.handoff.id).execution.status).toBe('interrupted');
          expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ authorizationId: replacement.authorizationId, modelRequests: 0 });
          expect(f.store.db.prepare('SELECT status FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
            .get(approved.receiptId).status).toBe('approved');
        } finally {
          f.store.reserveOwnerTaskContinuation = originalReserve;
          f.store.getManagedSessionExecutionChoice = originalGetChoice;
        }
        return;
      }
      if (governedColdRevoked) {
        await f.product.invokeOwnerAction('revokeManagedSessionHistoryGrant', [{ grantId: historyGrant.grantId }]);
        const creates = f.sessionController.createCount;
        const prompts = f.sessionController.prompts.length;
        const launch = await f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
        expect(launch).toMatchObject({ status: 'blocked', blockedReason: 'managed-session-governed-recovery-history-grant-revoked' });
        expect(launch.outcomeUnknown).not.toBe(true);
        expect(f.sessionController.createCount).toBe(creates);
        expect(f.sessionController.prompts).toHaveLength(prompts);
        expect(f.store.getHandoff(f.handoff.id).execution.status).toBe('interrupted');
        expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ authorizationId: replacement.authorizationId, modelRequests: 0 });
        expect(f.store.db.prepare('SELECT status FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
          .get(approved.receiptId).status).toBe('approved');
        return;
      }
      continuationGate = { started: deferred(), release: deferred() };
      f.sessionController.setNextFollowGate(continuationGate);
      const continued = f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
      const continuation = await waitForMatchingPrompt(f, continued, (item) => item.request.requestId !== original.request.requestId
        && item.request.requestId !== sourceEntry.request.requestId);
      expect(continuation.request.sessionId === sessionId).toBe(!governedCold);
      expect(continuation.request.requestId).not.toBe(original.request.requestId);
      if (governedCold) {
        projectPromptRequest(f, continuation.agent, continuation.request);
        const promptText = continuation.request.content.map((part) => part?.type === 'text' ? part.text : '').join('\n');
        expect(promptText).toContain('从已确认的剩余步骤继续');
        expect(promptText).not.toContain(originalText);
        if (governedColdArchive) expect(promptText).toContain('SYNTHETIC_PRIVATE_MARKER: task-one-only');
        else expect(promptText).not.toContain('SYNTHETIC_PRIVATE_MARKER: task-one-only');
        const archiveReads = f.store.db.prepare(`SELECT task_id,session_id,request_id,relative_path
          FROM workbench_task_memory_read_receipts WHERE task_id=?`).all(f.handoff.id);
        if (governedColdArchive) expect(archiveReads).toEqual([{ task_id: f.handoff.id,
          session_id: continuation.request.sessionId, request_id: continuation.request.requestId, relative_path: linkedPath }]);
        else expect(archiveReads).toEqual([]);
      }
      f.sessionController.acceptPrompt(continuation.request.sessionId);
      const launch = await continued;
      expect(launch.status).toBe('started');
      interruptedGate.release.resolve({ error: new Error('synthetic delayed original watch error') });
      expect(f.sessionController.createCount).toBe(governedCold ? 2 : 1);
      const resumedTurn = governedCold ? 1 : 3;
      const terminalSeq = governedCold ? 3 : 11;
      if (governedCold) {
        const receipt = f.store.db.prepare('SELECT * FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?').get(approved.receiptId);
        const intents = f.store.db.prepare(`SELECT * FROM workbench_agent_session_switch_intents WHERE employee_id=? AND task_id=?
          AND from_session_id=? AND target_session_id=? AND target_request_id=?`)
          .all(f.handoff.agentId, f.handoff.id, sessionId, continuation.request.sessionId, continuation.request.requestId);
        expect(receipt).toMatchObject({ status: 'started', from_session_id: sessionId, from_request_id: original.request.requestId,
          target_session_id: continuation.request.sessionId, target_request_id: continuation.request.requestId });
        expect(intents).toHaveLength(1);
        expect(intents[0]).toMatchObject({ employee_id: f.handoff.agentId, task_id: f.handoff.id, from_session_id: sessionId,
          target_session_id: continuation.request.sessionId, target_request_id: continuation.request.requestId, status: 'completed' });
        expect(JSON.parse(intents[0].resume_packet_json).executionBinding).toMatchObject({ sessionId,
          requestId: original.request.requestId, status: 'interrupted' });
        expect(intents[0].resume_packet_json).toBe(receipt.packet_json);
        const previousNative = f.store.db.prepare('SELECT * FROM workbench_native_text_authorizations WHERE authorization_id=?')
          .get(originalAuthorization.authorizationId);
        expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ authorizationId: replacement.authorizationId,
          status: 'active', modelRequests: 0 });
        expect(f.store.db.prepare(`UPDATE workbench_agent_session_switch_intents SET status='blocked'
          WHERE intent_id=? AND status='completed'`).run(intents[0].intent_id).changes).toBe(1);
        await expect(f.runtime.request(continuation.agent, resumedTurn)).rejects.toThrow('native-text-model-route-not-authorized');
        expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ authorizationId: replacement.authorizationId, modelRequests: 0 });
        expect(f.store.db.prepare(`UPDATE workbench_agent_session_switch_intents SET status='completed'
          WHERE intent_id=? AND status='blocked'`).run(intents[0].intent_id).changes).toBe(1);
        expect(f.store.db.prepare('SELECT * FROM workbench_native_text_authorizations WHERE authorization_id=?')
          .get(originalAuthorization.authorizationId)).toEqual(previousNative);
      }
      const continuationEvents = [
        { type: 'turn/start', seq: terminalSeq - 2, data: { turn: resumedTurn } },
        { type: 'user/message', seq: terminalSeq - 1, data: { source: { kind: 'user', rpcId: continuation.request.requestId }, content: continuation.request.content } },
      ];
      if (!governedCold) managedSessionHistories.set(sessionId, continuationEvents.reduce((state, event) => managedSessionHistoryProjection.apply(state, event), originalHistory));
      expect(f.store.getManagedSessionReuseForHandoff(f.handoff.id)).toMatchObject(governedCold ? { status: 'revoked',
        grantId: historyGrant.grantId, targetNativeAuthorizationId: originalAuthorization.authorizationId } : { status: 'running',
        grantId: nextHistoryGrant.grant_id, targetNativeAuthorizationId: replacement.authorizationId });
      if (governedCold) {
        const receipt = f.store.db.prepare('SELECT authorization_json FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
          .get(approved.receiptId);
        const receiptAuthorization = JSON.parse(receipt.authorization_json);
        expect(receiptAuthorization.managedSessionRotation).toMatchObject({ sessionMode: 'governed-new-session',
          handoffId: f.handoff.id, sessionId, sourceRequestId: original.request.requestId,
          authorizationId: replacement.authorizationId, allowArchiveExcerpts: governedColdArchive,
          archiveScopeDigest: governedColdArchive ? replacement.archiveScopeDigest : null });
        expect(oldChoice).toMatchObject({ nativeSessionSettings: null, nativeSessionSettingsInvalid: false });
        const { nativeSessionSettings, nativeSessionSettingsInvalid, ...oldChoiceIdentity } = oldChoice;
        expect(receiptAuthorization.managedSessionRotation.previousChoice).toEqual(oldChoiceIdentity);
        expect(receipt.authorization_json).not.toContain(originalText);
        expect(f.store.getManagedSessionExecutionChoice(f.handoff.id)).toMatchObject({ handoffId: oldChoice.handoffId,
          employeeId: oldChoice.employeeId, mode: 'new', assignmentId: null,
          nativeAuthorizationId: replacement.authorizationId, choiceSource: 'owner' });
      }
      await continuationGate.started.promise;
      const route = await f.runtime.request(continuation.agent, resumedTurn);
      await f.runtime.stream(continuation.agent, route, () => (async function* () { yield 'synthetic resumed chunk'; })());
      const firstColdTerminalReason = governedColdTwice ? 'aborted' : 'completed';
      const firstColdResultText = governedColdTwice ? 'synthetic first governed continuation partial answer'
        : JSON.stringify({ version: 1, summary: 'synthetic resumed result', metrics: [] });
      f.sessionController.appendEvents(continuation.request.sessionId, [
        { type: 'assistant/message', data: { turn: resumedTurn, message: { content: [{ type: 'text', text: firstColdResultText }] } } },
        { type: 'turn/end', data: { turn: resumedTurn, reason: { kind: firstColdTerminalReason } } },
      ]);
      if (governedColdTwice) f.store.failHandoffExecution(f.handoff.id, 'synthetic interrupted watch after terminal aborted turn',
        'interrupted', null, { sessionId: continuation.request.sessionId, requestId: continuation.request.requestId });
      const firstContinuationOutcome = governedColdTwice ? { error: new Error('synthetic delayed aborted turn watch close') } : { frames: [
        { type: 'event', event: { seq: terminalSeq, type: 'assistant/message', data: { turn: resumedTurn,
          message: { content: [{ type: 'text', text: firstColdResultText }] } } } },
        { type: 'event', event: { seq: terminalSeq + 1, type: 'turn/end', data: { turn: resumedTurn, reason: { kind: firstColdTerminalReason } } } },
      ] };
      continuationGate.release.resolve(firstContinuationOutcome);
      const firstColdExpectedStatus = governedColdTwice ? 'interrupted' : 'completed';
      for (let attempt = 0; attempt < 50 && f.store.getHandoff(f.handoff.id).execution.status !== firstColdExpectedStatus; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: firstColdExpectedStatus, requestId: continuation.request.requestId });
      expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ authorizationId: replacement.authorizationId, modelRequests: 1 });
      expect(f.store.getManagedSessionReuseForHandoff(f.handoff.id)).toMatchObject(governedCold ? { status: 'revoked',
        grantId: historyGrant.grantId, targetNativeAuthorizationId: originalAuthorization.authorizationId } : { status: 'completed',
        grantId: nextHistoryGrant.grant_id, targetNativeAuthorizationId: replacement.authorizationId });
      if (!governedCold) expect(JSON.parse(nextHistoryGrant.recovery_source_json)).toMatchObject({ requestId: original.request.requestId,
        sourceEvidenceDigest: inspected.review.sourceEvidenceDigest });
      expect(f.store.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(historyGrant.grantId)).toEqual(originalHistoryGrant);
      if (governedCold) expect(f.store.getManagedSessionExecutionChoice(f.handoff.id)).toMatchObject({ handoffId: oldChoice.handoffId,
        employeeId: oldChoice.employeeId, mode: 'new', assignmentId: null,
        nativeAuthorizationId: replacement.authorizationId, choiceSource: 'owner' });
      else expect(f.store.getManagedSessionExecutionChoice(f.handoff.id)).toMatchObject({ handoffId: oldChoice.handoffId,
        employeeId: oldChoice.employeeId, mode: 'reuse', assignmentId: oldChoice.assignmentId,
        nativeAuthorizationId: replacement.authorizationId, choiceSource: oldChoice.choiceSource });
      if (governedColdTwice) {
        const newSessionEvents = [
          { type: 'session/open', seq: 0, data: {} },
          { type: 'turn/start', seq: 1, data: { turn: 1 } },
          { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: continuation.request.requestId }, content: continuation.request.content } },
          { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: firstColdResultText }] } } },
          { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'aborted' } } },
        ];
        const newSessionHistory = newSessionEvents.reduce((state, event) => managedSessionHistoryProjection.apply(state, event),
          managedSessionHistoryProjection.init({ id: continuation.request.sessionId, isSeeded: false }, 0));
        managedSessionHistories.set(continuation.request.sessionId, newSessionHistory);
        const nextCheckpoint = f.product.contextGovernance.get(f.handoff.id);
        f.product.contextGovernance.saveCheckpoint({ handoffId: f.handoff.id, expectedVersion: nextCheckpoint?.version ?? 0,
          stage: 'analysis', progress: 'Owner 已核对第二次中断的合成证据', blockers: [], nextStep: '继续已确认的剩余工作',
          evidenceRefs: ['synthetic://managed-session-continuation-second'], archiveDisposition: 'no-content-change' });
        const inspectedAgain = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
        expect(inspectedAgain).toMatchObject({ status: 'reviewable', review: { sessionId: continuation.request.sessionId,
          requestId: continuation.request.requestId, terminalReason: 'aborted', originalTurnText: firstColdResultText } });
        const secondApproval = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
          expectedEvidence: buildTaskContinuationEvidence(inspectedAgain.review), confirmOriginalResultReviewed: true }]);
        expect(secondApproval, JSON.stringify(secondApproval)).toMatchObject({ status: 'approved' });
        if (governedColdTwiceCold) {
          f.runtime.agents.delete(continuation.request.sessionId);
          managedSessionHistories.delete(continuation.request.sessionId);
        }
        secondContinuationGate = { started: deferred(), release: deferred() };
        f.sessionController.setNextFollowGate(secondContinuationGate);
        const secondContinued = f.product.invokeOwnerAction('continueTaskContinuation', [{ receiptId: secondApproval.receiptId }]);
        const secondTurn = await waitForMatchingPrompt(f, secondContinued, (item) => item.request.requestId !== continuation.request.requestId
          && (governedColdTwiceCold || item.request.sessionId === continuation.request.sessionId));
        expect(secondTurn.request.sessionId === continuation.request.sessionId).toBe(!governedColdTwiceCold);
        expect(secondTurn.request.requestId).not.toBe(continuation.request.requestId);
        const secondResumedTurn = governedColdTwiceCold ? 1 : 2;
        const secondTerminalSeq = governedColdTwiceCold ? 3 : 7;
        projectPromptRequest(f, secondTurn.agent, secondTurn.request, secondResumedTurn);
        f.sessionController.acceptPrompt(secondTurn.request.sessionId);
        await secondContinuationGate.started.promise;
        expect((await secondContinued).status).toBe('started');
        expect(f.sessionController.createCount).toBe(governedColdTwiceCold ? 3 : 2);
        const secondRoute = await f.runtime.request(secondTurn.agent, secondResumedTurn);
        await f.runtime.stream(secondTurn.agent, secondRoute, () => (async function* () { yield 'synthetic second resumed chunk'; })());
        expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ authorizationId: replacement.authorizationId, modelRequests: 2 });
        const secondResultText = JSON.stringify({ version: 1, summary: 'synthetic second continuation result', metrics: [] });
        f.sessionController.appendEvents(secondTurn.request.sessionId, [
          { type: 'assistant/message', data: { turn: secondResumedTurn, message: { content: [{ type: 'text', text: secondResultText }] } } },
          { type: 'turn/end', data: { turn: secondResumedTurn, reason: { kind: 'completed' } } },
        ]);
        secondContinuationGate.release.resolve({ frames: [
          { type: 'event', event: { seq: secondTerminalSeq, type: 'assistant/message', data: { turn: secondResumedTurn,
            message: { content: [{ type: 'text', text: secondResultText }] } } } },
          { type: 'event', event: { seq: secondTerminalSeq + 1, type: 'turn/end', data: { turn: secondResumedTurn, reason: { kind: 'completed' } } } },
        ] });
        for (let attempt = 0; attempt < 50 && f.store.getHandoff(f.handoff.id).execution.status !== 'completed'; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'completed', requestId: secondTurn.request.requestId });
        expect(f.sessionController.prompts).toHaveLength(4);
        expect(f.store.getNativeTextAuthorization(f.handoff.id)).toMatchObject({ authorizationId: replacement.authorizationId, modelRequests: 2 });
        expect(f.store.db.prepare('SELECT * FROM workbench_managed_session_history_grants WHERE grant_id=?').get(historyGrant.grantId))
          .toEqual(originalHistoryGrant);
        expect(f.store.getManagedSessionExecutionChoice(f.handoff.id)).toMatchObject({ mode: 'new', assignmentId: null,
          nativeAuthorizationId: replacement.authorizationId, choiceSource: 'owner' });
      }
    } finally {
      sourceGate?.release.resolve({ frames: [] });
      interruptedGate?.release.resolve({ frames: [] });
      continuationGate?.release.resolve({ frames: [] });
      secondContinuationGate?.release.resolve({ frames: [] });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 30_000);

  it('shows an unstructured completed original turn for Owner review and binds its digest before continuation', async () => {
    const f = await fixture({ allowArchiveExcerpts: false, maxModelRequests: 3 });
    try {
      const firstStart = f.executor.start(f.handoff.id);
      const first = await waitForPrompt(f, firstStart);
      f.sessionController.acceptPrompt(first.request.sessionId);
      await firstStart;
      await f.executor.dispose();
      const checkpoint = f.product.contextGovernance.get(f.handoff.id);
      f.product.contextGovernance.saveCheckpoint({ handoffId: f.handoff.id, expectedVersion: checkpoint?.version ?? 0,
        stage: 'analysis', progress: '已检查可用记录', blockers: [], nextStep: 'Owner 核对原回答后再续作',
        evidenceRefs: ['synthetic://unstructured-original-answer'], archiveDisposition: 'no-content-change' });
      f.sessionController.appendEvents(first.request.sessionId, [
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'synthetic original answer: partial but terminal' }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ]);
      const inspected = await f.product.invokeOwnerAction('inspectTaskContinuation', [{ handoffId: f.handoff.id }]);
      expect(inspected).toMatchObject({ status: 'reviewable', review: {
        terminalReason: 'completed', originalResultReviewRequired: true,
        originalTurnText: 'synthetic original answer: partial but terminal',
        originalTurnDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      } });
      const notReviewed = await f.product.invokeOwnerAction('approveTaskContinuation', [{ handoffId: f.handoff.id,
        expectedEvidence: buildTaskContinuationEvidence(inspected.review), confirmOriginalResultReviewed: false }]);
      expect(notReviewed).toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-original-result-review-required' });
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_owner_task_continuation_receipts').get().count).toBe(0);
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.store.getHandoff(f.handoff.id).execution.status).toBe('interrupted');
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('issues an Owner grant, loads only linked synthetic Markdown, and gates the live DSH request', async () => {
    const f = await fixture();
    try {
      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      const live = f.store.getHandoff(f.handoff.id);
      expect(live.execution).toMatchObject({ status: 'starting', promptIntentAt: expect.any(String),
        promptIntentRequestId: request.requestId, promptIntentSessionId: request.sessionId });
      expect(request.content[0].text).toContain('SYNTHETIC_PRIVATE_MARKER: task-one-only');
      expect(request.content[0].text).toContain('只返回一个 JSON 对象');
      projectPromptRequest(f, agent, request);

      const route = await f.runtime.request(agent, 1);
      expect(route).toMatchObject({ provider, model: defaultModel });
      let dispatches = 0;
      const streamed = await f.runtime.stream(agent, route, () => {
        dispatches += 1;
        return (async function* () { yield 'synthetic-chunk'; })();
      });
      expect(streamed).toEqual(['synthetic-chunk']);
      expect(dispatches).toBe(1);
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(1);

      const definition = agent.ctx.tools.get('workbench_task_memory', agent);
      expect(definition).toBeTruthy();
      const exec = { agent, name: 'workbench_task_memory' };
      expect(f.runtime.guards.map((guard) => guard(exec))).toEqual([undefined]);
      expect(await f.runtime.agentRegistry.withInitiator(agent,
        () => f.executor.resolveCurrentAgentContext({ action: 'task-memory-read' }))).toMatchObject({ taskId: f.handoff.id,
          sessionId: request.sessionId, requestId: request.requestId });
      const memory = await f.runtime.agentRegistry.withInitiator(agent, () => definition.execute({ operation: 'read', relativePath: linkedPath }, exec));
      expect(JSON.parse(memory.result).text).toContain('SYNTHETIC_PRIVATE_MARKER: task-one-only');
      const receipt = f.store.db.prepare('SELECT employee_id,task_id,session_id,request_id,relative_path FROM workbench_task_memory_read_receipts').get();
      expect(receipt).toEqual({ employee_id: f.employee.id, task_id: f.handoff.id, session_id: agent.session.id,
        request_id: request.requestId, relative_path: linkedPath });

      f.sessionController.acceptPrompt();
      expect((await starting).execution.status).toBe('running');
      const runningRoute = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, runningRoute, () => (async function* () { yield 'running-step'; })());
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(2);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose();
      await f.scheduler.dispose();
      await f.toolGate.dispose();
      await f.product.close();
    }
  });

  it('rejects a second RPC in the same live turn before model dispatch', async () => {
    const f = await fixture();
    let starting;
    try {
      starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      const state = f.projections.get(agent.session.id);
      f.projections.set(agent.session.id, { ...state, state: f.projection.apply(state.state,
        { type: 'user/message', seq: 3, data: { source: { kind: 'user', rpcId: randomUUID() } } }) });
      await expect(f.runtime.request(agent, 1)).rejects.toThrow('native-text-model-route-not-authorized');
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(0);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('rejects dispatch when the employee is disabled after a route check with blank instructions', async () => {
    const f = await fixture({ instructions: '' });
    try {
      expect(f.store.getEnabledAgentProfile(f.employee.id).instructions).toBe('');
      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      const route = await f.runtime.request(agent, 1);
      expect(route).toMatchObject({ provider, model: defaultModel });

      f.store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(f.employee.id);
      let dispatches = 0;
      await expect(f.runtime.stream(agent, route, () => {
        dispatches += 1;
        return (async function* () { yield 'must-not-dispatch'; })();
      })).rejects.toThrow();
      expect(dispatches).toBe(0);
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(0);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('does not save a checkpoint when Owner revokes during deferred route validation', async () => {
    const f = await fixture({ allowArchiveExcerpts: false });
    const entered = deferred();
    const release = deferred();
    let starting;
    try {
      starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      f.setModelCatalogOverride(async () => {
        entered.resolve();
        await release.promise;
        return {
          default: { provider, model: defaultModel },
          groups: [
            { id: provider, name: provider, models: [{ id: defaultModel, name: defaultModel }] },
            { id: selectedProvider, name: selectedProvider, models: [{ id: selectedModel, name: selectedModel }] },
          ],
        };
      });

      const definition = agent.ctx.tools.get('workbench_save_task_checkpoint', agent);
      expect(definition).toBeTruthy();
      const before = f.product.contextGovernance.get(f.handoff.id);
      const exec = { agent, name: 'workbench_save_task_checkpoint' };
      const saving = f.runtime.agentRegistry.withInitiator(agent, () => definition.execute({
        expectedVersion: before?.version ?? 0, stage: 'analysis', progress: '合成进度', blockers: [], nextStep: '继续核验',
      }, exec));
      await entered.promise;
      await f.product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: f.handoff.id,
        authorizationId: f.grant.authorizationId }]);
      release.resolve();
      await expect(saving).rejects.toThrow('workbench-governance-tool-operation-not-authorized');
      expect(f.product.contextGovernance.get(f.handoff.id)).toEqual(before);
    } finally {
      release.resolve();
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('rejects a revoked grant before model dispatch', async () => {
    const f = await fixture();
    try {
      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      await f.product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: f.handoff.id,
        authorizationId: f.grant.authorizationId }]);
      await expect(f.runtime.request(agent, 1)).rejects.toThrow('native-text-model-route-not-authorized');
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(0);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('rejects a replaced registered handle and a host that is not ready without dispatch', async () => {
    const f = await fixture();
    try {
      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      f.runtime.makeAgent(agent.session.id);
      await expect(f.runtime.request(agent, 1)).rejects.toThrow('native-text-model-route-not-authorized');
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(0);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }

    const notReady = await fixture({ readiness: false });
    try {
      expect(() => notReady.executor.start(notReady.handoff.id)).toThrow('native-text-host-controls-not-ready');
      expect(notReady.sessionController.createCount).toBe(0);
      expect(notReady.sessionController.prompts).toHaveLength(0);
      expect(notReady.store.getNativeTextAuthorization(notReady.handoff.id).modelRequests).toBe(0);
    } finally {
      await notReady.executor.dispose(); await notReady.scheduler.dispose(); await notReady.toolGate.dispose(); await notReady.product.close();
    }
  });

  it('uses an employee-frozen route for a task with a per-Agent model selection', async () => {
    const f = await fixture({ modelSelection: { provider: selectedProvider, model: selectedModel } });
    try {
      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      expect(agent.model.current()).toEqual({ provider: selectedProvider, model: selectedModel });
      projectPromptRequest(f, agent, request);
      const route = await f.runtime.request(agent, 1);
      expect(route).toMatchObject({ provider: selectedProvider, model: selectedModel });
      const streamed = await f.runtime.stream(agent, route, () => (async function* () { yield 'selected-route'; })());
      expect(streamed).toEqual(['selected-route']);
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(1);
      f.sessionController.acceptPrompt();
      expect((await starting).execution.status).toBe('running');
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('stops before sending the prompt when DSH cannot prepare an explicitly selected model', async () => {
    const f = await fixture({ modelSelection: { provider: selectedProvider, model: selectedModel }, modelSelector: false });
    try {
      await f.executor.start(f.handoff.id);
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({
        status: 'failed', promptIntentAt: null, error: 'dsh-agent-session-model-selection-unavailable',
      });
      expect(f.sessionController.prompts).toHaveLength(0);
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(0);
    } finally {
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('keeps the current request memory tool available after its final dispatch and blocks another dispatch', async () => {
    const f = await fixture({ maxModelRequests: 1 });
    try {
      const starting = f.executor.start(f.handoff.id);
      const { request, agent } = await waitForPrompt(f, starting);
      projectPromptRequest(f, agent, request);
      const route = await f.runtime.request(agent, 1);
      let firstDispatch = 0;
      await f.runtime.stream(agent, route, () => {
        firstDispatch += 1;
        return (async function* () { yield 'last-authorized-dispatch'; })();
      });
      expect(firstDispatch).toBe(1);
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(1);
      const definition = agent.ctx.tools.get('workbench_task_memory', agent);
      const receiptCountBefore = Number(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts').get().count);
      const memory = await f.runtime.agentRegistry.withInitiator(agent,
        () => definition.execute({ operation: 'read', relativePath: linkedPath }, { agent, name: 'workbench_task_memory' }));
      expect(JSON.parse(memory.result).text).toContain('task-one-only');
      expect(Number(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_task_memory_read_receipts').get().count)).toBe(receiptCountBefore + 1);
      const nextRoute = await f.runtime.request(agent, 1);
      let nextDispatch = 0;
      await expect(f.runtime.stream(agent, nextRoute, () => {
        nextDispatch += 1;
        return (async function* () { yield 'must-not-dispatch'; })();
      })).rejects.toThrow();
      expect(nextDispatch).toBe(0);
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(1);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('keeps two parallel task sessions and linked Markdown reads isolated', async () => {
    const f = await fixture();
    try {
      const second = await addTask(f, { name: '第二', linkedPath: '02-项目档案/合成项目/第二任务.md', contents: 'SYNTHETIC_PRIVATE_MARKER: task-two-only' });
      await f.executor.setExecutionConcurrency(2);
      const firstStart = f.executor.start(f.handoff.id);
      const secondStart = f.executor.start(second.handoff.id);
      const [firstPrompt, secondPrompt] = await Promise.all([
        waitForMatchingPrompt(f, firstStart, (entry) => entry.request.content?.[0]?.text?.includes('读取当前任务的获准档案片段并总结')),
        waitForMatchingPrompt(f, secondStart, (entry) => entry.request.content?.[0]?.text?.includes('读取第二授权资料')),
      ]);
      const firstSession = firstPrompt.request.sessionId;
      const secondSession = secondPrompt.request.sessionId;
      projectPromptRequest(f, firstPrompt.agent, firstPrompt.request);
      projectPromptRequest(f, secondPrompt.agent, secondPrompt.request);
      const [firstRoute, secondRoute] = await Promise.all([
        f.runtime.request(firstPrompt.agent, 1), f.runtime.request(secondPrompt.agent, 1),
      ]);
      const [firstStream, secondStream] = await Promise.all([
        f.runtime.stream(firstPrompt.agent, firstRoute, () => (async function* () { yield 'first'; })()),
        f.runtime.stream(secondPrompt.agent, secondRoute, () => (async function* () { yield 'second'; })()),
      ]);
      expect(firstStream).toEqual(['first']); expect(secondStream).toEqual(['second']);
      const firstTool = firstPrompt.agent.ctx.tools.get('workbench_task_memory', firstPrompt.agent);
      const secondTool = secondPrompt.agent.ctx.tools.get('workbench_task_memory', secondPrompt.agent);
      const firstRead = await f.runtime.agentRegistry.withInitiator(firstPrompt.agent,
        () => firstTool.execute({ operation: 'read', relativePath: linkedPath }, { agent: firstPrompt.agent, name: 'workbench_task_memory' }));
      const secondRead = await f.runtime.agentRegistry.withInitiator(secondPrompt.agent,
        () => secondTool.execute({ operation: 'read', relativePath: '02-项目档案/合成项目/第二任务.md' }, { agent: secondPrompt.agent, name: 'workbench_task_memory' }));
      expect(JSON.parse(firstRead.result).text).toContain('task-one-only');
      expect(JSON.parse(firstRead.result).text).not.toContain('task-two-only');
      expect(JSON.parse(secondRead.result).text).toContain('task-two-only');
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(1);
      expect(f.store.getNativeTextAuthorization(second.handoff.id).modelRequests).toBe(1);
      f.sessionController.acceptPrompt(firstSession); f.sessionController.acceptPrompt(secondSession);
      const [firstResult, secondResult] = await Promise.all([firstStart, secondStart]);
      expect(firstResult.execution.status).toBe('running'); expect(secondResult.execution.status).toBe('running');
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('runs a schedule-verified CEO patrol through a derived Native grant, per-stream parent budget, scoped tools, and metrics guard', async () => {
    const f = await fixture({ maxModelRequests: 3, allowArchiveExcerpts: false });
    let releaseScope;
    try {
      const owner = (method, args = []) => f.product.invokeOwnerAction(method, args);
      f.store.saveProjectProgress({ projectName: '合成项目', checkDate: '2000-01-01', lastProgressDate: '2026-11-14',
        lastProgressNote: '本项目进展标记', businessStatus: 'blocked', statusReason: '本项目阻塞标记' });
      const foreignCard = f.store.saveCard({ title: '异项目隔离卡', projectName: '隔离项目', description: 'metadata-only' });
      f.store.saveProjectProgress({ projectName: '隔离项目', checkDate: '2000-01-01', lastProgressDate: '2026-11-14',
        lastProgressNote: '越项目进展标记', businessStatus: 'blocked', statusReason: '越项目阻塞标记' });
      const previewInput = { cardId: f.card.id, allowArchiveExcerpts: false, expiresAt: Date.now() + 10 * 60_000,
        maxPatrols: 3, maxDispatches: 1, maxModelRequests: 2 };
      const preview = await owner('previewCeoControlledPatrolGrant', [previewInput]);
      const grant = await owner('issueCeoControlledPatrolGrant', [{ ...previewInput, expectedPreviewDigest: preview.previewDigest }]);

      let scheduleRow;
      const scheduleProvider = {
        async create(sessionId) { scheduleRow = { id: 'synthetic-controlled-schedule', sessionId, status: 'active', lastDelivery: null }; return scheduleRow; },
        async catalog() { return scheduleRow ? [scheduleRow] : []; },
        async delete({ id }) { if (scheduleRow?.id !== id) return { deleted: false }; scheduleRow.status = 'deleted'; return { deleted: true }; },
      };
      f.product.setDshScheduleService(scheduleProvider);
      const created = await owner('createCeoControlledSchedule', [{ selector: { every_seconds: 3600 }, maxOccurrences: 2, grantId: grant.grantId }]);
      expect(created).toMatchObject({ enabled: true, scheduleId: 'synthetic-controlled-schedule',
        controlledGrantId: grant.grantId, controlledProjectName: '合成项目', status: 'active' });
      expect(created.controlledEnabledAt).toBeTruthy();
      const ownerState = await owner('getCeoControlledPatrolState');
      expect(ownerState.scheduleBinding).toMatchObject({ enabled: true, scheduleId: created.scheduleId,
        controlledGrantId: grant.grantId, controlledProjectName: '合成项目', maxOccurrences: 2 });
      f.store.createHandoff({ requestId: randomUUID(), goal: '合成待处理业务变化', cardId: f.card.id, agentId: f.employee.id });
      const scheduledAt = new Date(Date.now() + 1000).toISOString();
      scheduleRow.lastDelivery = { messageId: 'synthetic-delivery-1', scheduledAt };
      const intakeSessionId = f.product.getCeoScheduleIntakeState().sessionId;
      expect(intakeSessionId).toMatch(/^ceo-intake-/u);

      const scheduled = f.product.ceoScheduleAdapter.acceptLatestScheduledDelivery(intakeSessionId);
      const { request, agent } = await waitForPrompt(f, scheduled);
      const handoff = f.store.db.prepare(`SELECT id FROM workbench_handoffs WHERE id IN
        (SELECT handoff_id FROM workbench_ceo_controlled_occurrences WHERE schedule_id=?)`).get(created.scheduleId);
      expect(handoff?.id).toBeTruthy();
      const occurrence = f.store.db.prepare(`SELECT occurrence_id AS occurrenceId,status,native_authorization_id AS authorizationId
        FROM workbench_ceo_controlled_occurrences WHERE handoff_id=?`).get(handoff.id);
      expect(occurrence).toMatchObject({ status: 'queued', authorizationId: expect.any(String) });
      const nativeGrant = f.store.getNativeTextAuthorization(handoff.id);
      expect(nativeGrant).toMatchObject({ employeeId: DEFAULT_CEO_AGENT_ID, status: 'active', allowArchiveExcerpts: false,
        maxModelRequests: 2, authorizationId: occurrence.authorizationId });
      expect(agent.ctx.tools.get('workbench_ceo_controlled_patrol', agent)?.name).toBe('workbench_ceo_controlled_patrol');

      projectPromptRequest(f, agent, request);
      const route = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic CEO dispatch one'; })());
      await f.runtime.stream(agent, route, () => (async function* () { yield 'synthetic CEO dispatch two'; })());
      expect(f.store.getNativeTextAuthorization(handoff.id).modelRequests).toBe(2);
      expect(f.product.ceoControlledPatrol.getGrant(grant.grantId).modelRequests).toBe(2);
      await expect(f.runtime.stream(agent, route, () => (async function* () { yield 'must not dispatch'; })()))
        .rejects.toThrow('native-text-model-request-not-authorized');
      expect(f.store.getNativeTextAuthorization(handoff.id).modelRequests).toBe(2);
      expect(f.product.ceoControlledPatrol.getGrant(grant.grantId).modelRequests).toBe(2);

      f.sessionController.acceptPrompt(request.sessionId);
      await scheduled;
      const tool = agent.ctx.tools.get('workbench_ceo_controlled_patrol', agent);
      const runTool = (operation) => f.runtime.agentRegistry.withInitiator(agent,
        () => tool.execute({ operation }, { agent, name: tool.name }));
      const requestId = f.store.getHandoff(handoff.id).execution.requestId;
      f.store.db.prepare('UPDATE workbench_handoffs SET execution_request_id=? WHERE id=?').run('synthetic-wrong-request', handoff.id);
      await expect(runTool('read-project-state')).rejects.toThrow();
      f.store.db.prepare('UPDATE workbench_handoffs SET execution_request_id=? WHERE id=?').run(requestId, handoff.id);
      const metadata = JSON.parse((await runTool('read-project-state')).result);
      expect(metadata.projectName).toBe('合成项目');
      expect(metadata.cards.every((card) => f.store.getCard(card.id)?.projectName === '合成项目')).toBe(true);
      expect(metadata.projectProgress).toMatchObject({ projectName: '合成项目', checkDate: '2000-01-01', checkDue: true,
        lastProgressNote: '本项目进展标记', businessStatus: 'blocked', statusReason: '本项目阻塞标记' });
      expect(JSON.stringify(metadata)).not.toContain('SYNTHETIC_PRIVATE_MARKER');
      expect(JSON.stringify(metadata)).not.toContain('越项目');
      const dispatch = JSON.parse((await runTool('dispatch-required-archive-maintenance')).result);
      expect(dispatch.status).toBe('no_work');
      expect(f.store.db.prepare(`SELECT status,result_kind AS resultKind FROM workbench_ceo_controlled_dispatches
        WHERE occurrence_id=?`).get(occurrence.occurrenceId)).toMatchObject({ status: 'completed', resultKind: 'no-work' });
      await expect(runTool('dispatch-required-archive-maintenance')).rejects.toThrow('ceo-controlled-budget-dispatches-exhausted');

      const current = f.store.getHandoff(handoff.id);
      expect(() => f.store.completeHandoffExecution(handoff.id, current.execution.sessionId,
        { summary: 'synthetic summary', metrics: [{}] }, current.execution.requestId))
        .toThrow('ceo-controlled-metrics-write-forbidden');
      const completed = f.store.completeHandoffExecution(handoff.id, current.execution.sessionId,
        { summary: 'synthetic summary', metrics: [] }, current.execution.requestId);
      expect(completed.execution.status).toBe('completed');
      scheduleRow.lastDelivery = { messageId: 'synthetic-delivery-2', scheduledAt: new Date(Date.now() + 2000).toISOString() };
      const nextTick = await f.product.ceoScheduleAdapter.acceptLatestScheduledDelivery(intakeSessionId);
      expect(nextTick.status).toBe('unchanged');
      expect(f.store.db.prepare('SELECT status FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?')
        .get(occurrence.occurrenceId).status).toBe('queued');
      expect(f.store.getHandoff(handoff.id).execution.status).toBe('completed');
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_controlled_occurrences WHERE schedule_id=?')
        .get(created.scheduleId).count).toBe(1);

      const scopeEntered = deferred();
      releaseScope = deferred();
      f.setModelCatalogOverride(async () => {
        scopeEntered.resolve();
        await releaseScope.promise;
        return { default: { provider, model: defaultModel }, groups: [
          { id: provider, name: provider, models: [{ id: defaultModel, name: defaultModel }] },
          { id: selectedProvider, name: selectedProvider, models: [{ id: selectedModel, name: selectedModel }] },
        ] };
      });
      scheduleRow.lastDelivery = { messageId: 'synthetic-revoked-unchanged', scheduledAt: new Date(Date.now() + 3000).toISOString() };
      const noChangeWithRevocation = f.product.ceoScheduleAdapter.acceptLatestScheduledDelivery(intakeSessionId);
      await scopeEntered.promise;
      await owner('revokeCeoControlledPatrolGrant', [{ grantId: grant.grantId }]);
      await expect(runTool('read-project-state')).rejects.toThrow();
      releaseScope.resolve();
      await expect(noChangeWithRevocation).resolves.toMatchObject({ status: 'blocked',
        reason: 'controlled-grant-or-scope-unavailable' });
      expect(f.store.db.prepare("SELECT outcome,reason FROM workbench_ceo_schedule_intake_receipts WHERE delivery_message_id='synthetic-revoked-unchanged'")
        .get()).toMatchObject({ outcome: 'denied', reason: 'controlled-grant-or-scope-unavailable' });
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_controlled_occurrences WHERE schedule_id=?')
        .get(created.scheduleId).count).toBe(1);

      expect(metadata.cards.some((card) => card.id === foreignCard.id)).toBe(false);
      f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='interrupted' WHERE id=?").run(handoff.id);
      expect(await owner('inspectTaskContinuation', [{ handoffId: handoff.id }])).toMatchObject({ status: 'blocked',
        blockedReason: 'task-continuation-interrupted-result-present' });
      expect(await owner('approveTaskContinuation', [{ handoffId: handoff.id, expectedEvidence: {}, confirmOriginalResultReviewed: false }]))
        .toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-interrupted-result-present' });
      await expect(owner('getNativeTextAuthorizationPreview', [{ handoffId: handoff.id, forContinuation: true }]))
        .rejects.toThrow('ceo-controlled-interrupted-recovery-binding-invalid');
    } finally {
      releaseScope?.resolve();
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 20000);

  it('accepts only a committed schedule-only intake before model preparation and deduplicates the delivery', async () => {
    const f = await fixture({ maxModelRequests: 3, allowArchiveExcerpts: false });
    try {
      const owner = (method, args = []) => f.product.invokeOwnerAction(method, args);
      const previewInput = { cardId: f.card.id, allowArchiveExcerpts: false, expiresAt: Date.now() + 10 * 60_000,
        maxPatrols: 2, maxDispatches: 1, maxModelRequests: 2 };
      const grantPreview = await owner('previewCeoControlledPatrolGrant', [previewInput]);
      const grant = await owner('issueCeoControlledPatrolGrant', [{ ...previewInput, expectedPreviewDigest: grantPreview.previewDigest }]);
      const projectProgress = { projectName: f.card.projectName, checkDate: null, lastProgressDate: null,
        lastProgressNote: '', businessStatus: 'normal', statusReason: '' };
      f.store.saveProjectProgress(projectProgress);
      let scheduleRow;
      f.product.setDshScheduleService({
        async create(sessionId) { scheduleRow = { id: 'synthetic-prestep-schedule', sessionId, status: 'active', lastDelivery: [] }; return scheduleRow; },
        async catalog() { return scheduleRow ? [scheduleRow] : []; },
        async delete() { return { deleted: true }; },
      });
      const created = await owner('createCeoControlledSchedule', [{ selector: { every_seconds: 3600 }, maxOccurrences: 2, grantId: grant.grantId }]);
      const intakeSessionId = f.product.getCeoScheduleIntakeState().sessionId;
      const intakeAgent = f.runtime.agentRegistry.get(intakeSessionId);
      const preStep = intakeAgent.handlers.get('agent/pre-step')?.at(-1);
      expect(intakeAgent).toBeTruthy();
      expect(preStep).toBeTypeOf('function');
      let downstream = 0;
      const runPreStep = (messages, signal = new AbortController().signal) => preStep({ agent: intakeAgent, messages, signal,
        step: 1, turn: 1 }, async () => { downstream += 1; return { kind: 'continue', messages }; });
      const ordinary = { id: 'ordinary-user-message', source: { kind: 'user' } };
      await expect(runPreStep([ordinary])).resolves.toMatchObject({ kind: 'continue' });
      await expect(runPreStep([{ id: 'schedule-message', source: { kind: 'schedule' } }, ordinary]))
        .resolves.toMatchObject({ kind: 'continue' });
      await expect(runPreStep([{ source: { kind: 'schedule' } }])).resolves.toEqual({ kind: 'reject' });
      expect(f.store.db.prepare("SELECT outcome,reason FROM workbench_ceo_schedule_intake_receipts WHERE reason='schedule-message-id-invalid'")
        .get()).toMatchObject({ outcome: 'denied', reason: 'schedule-message-id-invalid' });
      expect(downstream).toBe(2);

      const deliver = async (messageId, scheduledAt) => {
        const intake = runPreStep([{ id: messageId, source: { kind: 'schedule' } }]);
        for (let attempt = 0; attempt < 50 && !intakeAgent.handlers.get('schedule/changed')?.length; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        expect(intakeAgent.handlers.get('schedule/changed')?.length).toBe(1);
        scheduleRow.lastDelivery = [...(Array.isArray(scheduleRow.lastDelivery) ? scheduleRow.lastDelivery
          : scheduleRow.lastDelivery ? [scheduleRow.lastDelivery] : []), { messageId, scheduledAt }];
        for (const listener of [...intakeAgent.handlers.get('schedule/changed')]) listener();
        return intake;
      };
      const firstMessageId = 'synthetic-post-commit-unchanged';
      const firstScheduledAt = new Date(Date.now() + 1000).toISOString();
      await expect(deliver(firstMessageId, firstScheduledAt)).resolves.toEqual({ kind: 'reject' });
      expect(f.sessionController.prompts).toHaveLength(0);
      expect(f.store.db.prepare('SELECT status,patrol_id AS patrolId,business_fingerprint AS businessFingerprint FROM workbench_ceo_schedule_occurrences')
        .get()).toMatchObject({ status: 'processed', patrolId: null, businessFingerprint: f.product.ceoScheduleAdapter.getState().businessFingerprint });
      expect(f.scheduler.status()).toMatchObject({ active: 0, queued: 0 });

      f.store.saveProjectProgress({ ...projectProgress, lastProgressDate: '2026-11-14', lastProgressNote: '合成进展变化触发巡查' });
      const changedFingerprint = f.product.ceoManualOperations.getBusinessFingerprint();
      expect(changedFingerprint).not.toBe(f.product.ceoScheduleAdapter.getState().businessFingerprint);
      const messageId = 'synthetic-post-commit-changed';
      const intake = deliver(messageId, new Date(Date.now() + 2000).toISOString());
      const patrolPrompt = await waitForPrompt(f, intake);
      expect(patrolPrompt.request.sessionId).not.toBe(intakeSessionId);
      f.sessionController.acceptPrompt(patrolPrompt.request.sessionId);
      await expect(intake).resolves.toEqual({ kind: 'reject' });
      expect(downstream).toBe(2);
      expect(f.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.product.ceoScheduleAdapter.getState().businessFingerprint).toBe(changedFingerprint);

      await expect(runPreStep([{ id: messageId, source: { kind: 'schedule' } }])).resolves.toEqual({ kind: 'reject' });
      expect(downstream).toBe(2);
      expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_schedule_occurrences').get().count).toBe(2);
      expect(f.sessionController.prompts).toHaveLength(1);

      const abort = new AbortController();
      const aborted = runPreStep([{ id: 'synthetic-aborted-intake', source: { kind: 'schedule' } }], abort.signal);
      for (let attempt = 0; attempt < 50 && !intakeAgent.handlers.get('schedule/changed')?.length; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      abort.abort();
      await expect(aborted).resolves.toEqual({ kind: 'reject' });
      expect(f.store.db.prepare("SELECT outcome,reason FROM workbench_ceo_schedule_intake_receipts WHERE reason='schedule-intake-turn-aborted'")
        .get()).toMatchObject({ outcome: 'denied', reason: 'schedule-intake-turn-aborted' });

      const unloading = runPreStep([{ id: 'synthetic-unloaded-intake', source: { kind: 'schedule' } }]);
      for (let attempt = 0; attempt < 50 && !intakeAgent.handlers.get('schedule/changed')?.length; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      f.product.ceoScheduleIntake.dispose();
      await expect(unloading).resolves.toEqual({ kind: 'reject' });
      expect(f.store.db.prepare("SELECT outcome,reason FROM workbench_ceo_schedule_intake_receipts WHERE delivery_message_id='synthetic-unloaded-intake'")
        .get()).toMatchObject({ outcome: 'denied', reason: 'schedule-intake-lifecycle-invalid' });
      expect(intakeAgent.handlers.get('schedule/changed') ?? []).toHaveLength(0);
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 20_000);

  it('does not write a derived Native grant after a controlled intake is aborted or unloaded during route resolution', async () => {
    for (const lifecycle of ['abort', 'unload']) {
      const f = await fixture({ maxModelRequests: 3, allowArchiveExcerpts: false });
      const routeEntered = deferred();
      const releaseRoute = deferred();
      try {
        const controlled = await createControlledIntakeFixture(f, `synthetic-route-guard-${lifecycle}`);
        let routeCalls = 0;
        f.setModelCatalogOverride(async () => {
          routeCalls += 1;
          if (routeCalls === 4) { routeEntered.resolve(); await releaseRoute.promise; }
          return { default: { provider, model: defaultModel }, groups: [
            { id: provider, name: provider, models: [{ id: defaultModel, name: defaultModel }] },
          ] };
        });
        const abort = new AbortController();
        const intake = deliverControlledIntake(controlled, `synthetic-derived-native-${lifecycle}`, abort.signal);
        const routeStarted = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), 1000);
          routeEntered.promise.then(() => { clearTimeout(timer); resolve(true); });
        });
        expect(routeStarted, `derived authorization route did not start; routeCalls=${routeCalls}`).toBe(true);
        expect(routeCalls).toBe(4);
        const occurrence = f.store.db.prepare(`SELECT occurrence_id AS occurrenceId,handoff_id AS handoffId,status
          FROM workbench_ceo_controlled_occurrences WHERE schedule_id=?`).get(controlled.schedule.scheduleId);
        expect(occurrence).toMatchObject({ status: 'reserved', handoffId: expect.any(String) });
        expect(Number(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_native_text_authorizations WHERE handoff_id=?')
          .get(occurrence.handoffId).count)).toBe(0);

        if (lifecycle === 'abort') abort.abort();
        else f.product.ceoScheduleIntake.dispose();
        await expect(intake).resolves.toEqual({ kind: 'reject' });
        releaseRoute.resolve();

        let admission;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          admission = f.store.db.prepare(`SELECT status,admission_unknown AS admissionUnknown FROM workbench_ceo_schedule_occurrences
            WHERE delivery_message_id=?`).get(`synthetic-derived-native-${lifecycle}`);
          if (admission?.admissionUnknown === 1) break;
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        expect(admission).toMatchObject({ status: 'processing', admissionUnknown: 1 });
        expect(f.store.getHandoff(occurrence.handoffId).execution.promptIntentAt).toBeNull();
        expect(Number(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_native_text_authorizations WHERE handoff_id=?')
          .get(occurrence.handoffId).count)).toBe(0);
        expect(f.sessionController.prompts).toHaveLength(0);
        expect(f.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
        expect(f.product.ceoControlledPatrol.getGrant(controlled.grant.grantId)).toMatchObject({ patrols: 1, modelRequests: 0 });
      } finally {
        releaseRoute.resolve();
        f.sessionController.acceptPrompt();
        await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
      }
    }
  }, 20_000);

  it('writes and enqueues a derived Native grant when the controlled intake remains live through route resolution', async () => {
    const f = await fixture({ maxModelRequests: 3, allowArchiveExcerpts: false });
    const routeEntered = deferred();
    const releaseRoute = deferred();
    try {
      const controlled = await createControlledIntakeFixture(f, 'synthetic-route-guard-live');
      let routeCalls = 0;
      f.setModelCatalogOverride(async () => {
        routeCalls += 1;
        if (routeCalls === 4) { routeEntered.resolve(); await releaseRoute.promise; }
        return { default: { provider, model: defaultModel }, groups: [
          { id: provider, name: provider, models: [{ id: defaultModel, name: defaultModel }] },
        ] };
      });
      const prompt = f.sessionController.waitForPrompt((entry) => entry.request.sessionId !== controlled.intakeSessionId);
      const intake = deliverControlledIntake(controlled, 'synthetic-derived-native-live');
      const routeStarted = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 1000);
        routeEntered.promise.then(() => { clearTimeout(timer); resolve(true); });
      });
      expect(routeStarted, `derived authorization route did not start; routeCalls=${routeCalls}`).toBe(true);
      expect(routeCalls).toBe(4);
      const occurrence = f.store.db.prepare(`SELECT occurrence_id AS occurrenceId,handoff_id AS handoffId,status
        FROM workbench_ceo_controlled_occurrences WHERE schedule_id=?`).get(controlled.schedule.scheduleId);
      expect(occurrence).toMatchObject({ status: 'reserved', handoffId: expect.any(String) });
      expect(Number(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_native_text_authorizations WHERE handoff_id=?')
        .get(occurrence.handoffId).count)).toBe(0);
      releaseRoute.resolve();
      await expect(intake).resolves.toEqual({ kind: 'reject' });
      const childPrompt = await prompt;
      expect(childPrompt.request.sessionId).not.toBe(controlled.intakeSessionId);
      const queued = f.store.db.prepare(`SELECT status,native_authorization_id AS authorizationId FROM workbench_ceo_controlled_occurrences
        WHERE occurrence_id=?`).get(occurrence.occurrenceId);
      expect(queued).toMatchObject({ status: 'queued', authorizationId: expect.any(String) });
      expect(f.store.getNativeTextAuthorization(occurrence.handoffId)).toMatchObject({
        authorizationId: queued.authorizationId, status: 'active', maxModelRequests: 2, modelRequests: 0,
      });
      expect(f.product.ceoControlledPatrol.getGrant(controlled.grant.grantId)).toMatchObject({ patrols: 1, modelRequests: 0 });
      expect(f.scheduler.status()).toMatchObject({ active: 0, queued: 0 });
    } finally {
      releaseRoute.resolve();
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 20_000);

  it('continues a truly interrupted controlled CEO occurrence only after evidence review and Native rebind', async () => {
    const f = await fixture({ maxModelRequests: 4, allowArchiveExcerpts: false });
    let replacementExecutor;
    try {
      const owner = (method, args = []) => f.product.invokeOwnerAction(method, args);
      const previewInput = { cardId: f.card.id, allowArchiveExcerpts: false, expiresAt: Date.now() + 30 * 60_000,
        maxPatrols: 2, maxDispatches: 1, maxModelRequests: 4 };
      const grantPreview = await owner('previewCeoControlledPatrolGrant', [previewInput]);
      const mother = await owner('issueCeoControlledPatrolGrant', [{ ...previewInput, expectedPreviewDigest: grantPreview.previewDigest }]);
      let scheduleRow;
      const scheduleProvider = {
        async create(sessionId) { scheduleRow = { id: 'synthetic-continuation-schedule', sessionId, status: 'active', lastDelivery: null }; return scheduleRow; },
        async catalog() { return scheduleRow ? [scheduleRow] : []; },
        async delete({ id }) { if (scheduleRow?.id !== id) return { deleted: false }; scheduleRow.status = 'deleted'; return { deleted: true }; },
      };
      f.product.setDshScheduleService(scheduleProvider);
      const schedule = await owner('createCeoControlledSchedule', [{ selector: { every_seconds: 3600 }, maxOccurrences: 2, grantId: mother.grantId }]);
      f.store.createHandoff({ requestId: randomUUID(), goal: '合成待处理业务变化', cardId: f.card.id, agentId: f.employee.id });
      const scheduledAt = new Date(Date.now() + 1000).toISOString();
      scheduleRow.lastDelivery = { messageId: 'synthetic-continuation-delivery', scheduledAt };
      const intakeSessionId = f.product.getCeoScheduleIntakeState().sessionId;
      const scheduled = f.product.ceoScheduleAdapter.acceptLatestScheduledDelivery(intakeSessionId);
      const { request, agent } = await waitForPrompt(f, scheduled);
      const occurrence = f.store.db.prepare(`SELECT occurrence_id AS occurrenceId,handoff_id AS handoffId,status,
        native_authorization_id AS nativeAuthorizationId FROM workbench_ceo_controlled_occurrences WHERE schedule_id=?`).get(schedule.scheduleId);
      expect(occurrence).toMatchObject({ status: 'queued', handoffId: expect.any(String), nativeAuthorizationId: expect.any(String) });
      projectPromptRequest(f, agent, request);
      const firstRoute = await f.runtime.request(agent, 1);
      await f.runtime.stream(agent, firstRoute, () => (async function* () { yield 'synthetic original CEO request'; })());
      expect(f.store.getNativeTextAuthorization(occurrence.handoffId).modelRequests).toBe(1);
      expect(f.product.ceoControlledPatrol.getGrant(mother.grantId).modelRequests).toBe(1);

      f.sessionController.appendEvents(request.sessionId, [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }]);
      f.sessionController.acceptPrompt(request.sessionId);
      await scheduled;
      await f.executor.dispose();
      expect(f.store.getHandoff(occurrence.handoffId).execution).toMatchObject({ status: 'interrupted', result: null });
      expect(f.product.ceoControlledPatrol.reconcileOccurrence(occurrence.occurrenceId).occurrence.status).toBe('outcome_unknown');
      const checkpoint = f.product.contextGovernance.get(occurrence.handoffId);
      f.product.contextGovernance.saveCheckpoint({ handoffId: occurrence.handoffId, expectedVersion: checkpoint?.version ?? 0,
        stage: 'analysis', progress: '合成续作前已核对状态', blockers: [], nextStep: '继续尚未完成的检查',
        evidenceRefs: ['synthetic://ceo-continuation'], archiveDisposition: 'no-content-change' });

      const inspected = await owner('inspectTaskContinuation', [{ handoffId: occurrence.handoffId }]);
      expect(inspected).toMatchObject({ status: 'reviewable', controlledRecovery: {
        occurrenceId: occurrence.occurrenceId, grantId: mother.grantId, projectName: '合成项目',
        nativeAuthorizationId: occurrence.nativeAuthorizationId, nativeRenewed: false,
      } });
      const oldNative = f.store.getNativeTextAuthorization(occurrence.handoffId);
      expect(await owner('revokeNativeTextAuthorization', [{ handoffId: occurrence.handoffId, authorizationId: oldNative.authorizationId }]))
        .toMatchObject({ revoked: true });
      const nativePreview = await owner('getNativeTextAuthorizationPreview', [{ handoffId: occurrence.handoffId, forContinuation: true }]);
      expect(nativePreview.controlledContinuation).toMatchObject({ occurrenceId: occurrence.occurrenceId,
        grantId: mother.grantId, modelRequests: 1, maxModelRequests: 4 });
      await expect(owner('issueNativeTextAuthorization', [{ handoffId: occurrence.handoffId, forContinuation: true,
        expectedPreviewDigest: nativePreview.previewDigestWithoutArchive,
        expectedControlledContinuationDigest: nativePreview.controlledContinuationDigest,
        expiresAt: mother.expiresAt + 1, maxModelRequests: 2, allowArchiveExcerpts: false }]))
        .rejects.toThrow('ceo-controlled-interrupted-recovery-authorization-stale');
      const nativeAuthorization = await owner('issueNativeTextAuthorization', [{ handoffId: occurrence.handoffId, forContinuation: true,
        expectedPreviewDigest: nativePreview.previewDigestWithoutArchive,
        expectedControlledContinuationDigest: nativePreview.controlledContinuationDigest,
        expiresAt: Date.now() + 10 * 60_000, maxModelRequests: 2, allowArchiveExcerpts: false }]);
      expect(nativeAuthorization).toMatchObject({ status: 'active', modelRequests: 0, maxModelRequests: 2 });
      const rebound = f.store.db.prepare(`SELECT native_authorization_id AS nativeAuthorizationId,status,continuation_receipt_id AS receiptId,reason
        FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`).get(occurrence.occurrenceId);
      expect(rebound).toMatchObject({ nativeAuthorizationId: nativeAuthorization.authorizationId, status: 'outcome_unknown',
        receiptId: null, reason: 'owner-renewed-native-authorization' });

      const rechecked = await owner('inspectTaskContinuation', [{ handoffId: occurrence.handoffId }]);
      expect(rechecked.controlledRecovery.nativeRenewed).toBe(true);
      const approved = await owner('approveTaskContinuation', [{ handoffId: occurrence.handoffId,
        expectedEvidence: buildTaskContinuationEvidence(rechecked.review), confirmOriginalResultReviewed: false }]);
      expect(approved.status).toBe('approved');
      const receipt = f.store.db.prepare('SELECT authorization_json FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?').get(approved.receiptId);
      expect(JSON.parse(receipt.authorization_json).controlledRecovery).toMatchObject({ occurrenceId: occurrence.occurrenceId,
        grantId: mother.grantId, projectName: '合成项目', nativeAuthorizationId: nativeAuthorization.authorizationId });

      const lifecycle = new SessionLifecycle({ store: f.store, sessionController: f.sessionController,
        agentRegistry: f.runtime.agentRegistry, contextGovernance: f.product.contextGovernance,
        authorizeHistoryRead: (args) => f.product.authorizeSessionHistoryRead(args) });
      replacementExecutor = new HandoffExecutor({ store: f.store, sessionController: f.sessionController, cwd: f.stateDir,
        agentRegistry: f.runtime.agentRegistry, sessionTitle: f.runtime.sessionTitle, defineTool: (definition) => definition,
        createUserMessage: (message) => message, boundContextSummary: (summary) => summary,
        resolveExecutionModel: (...args) => f.product.resolveExecutionModel(...args), contextGovernance: f.product.contextGovernance,
        sessionLifecycle: lifecycle, additionalAgentTools: f.product.additionalAgentTools,
        authorizeNativeModelRoute: f.product.authorizeNativeModelRoute, loadTaskMemoryForPrompt: f.product.loadTaskMemoryForPrompt,
        authorizeNativeToolOperation: f.product.authorizeNativeToolOperation, authorizeNativeTaskRequest: f.authorizeNativeTaskRequest,
        getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true,
          nativeAuthorizationReady: f.scheduler.isNativeAuthorizationReady(), requestIdentityReady: true }) });
      f.product.attachExecutor(replacementExecutor);
      const continued = owner('continueTaskContinuation', [{ receiptId: approved.receiptId }]);
      const next = await f.sessionController.waitForPrompt((entry) => entry.request.sessionId === request.sessionId
        && entry.request.requestId !== request.requestId
        && entry.request.requestId === f.store.getHandoff(occurrence.handoffId).execution.requestId);
      f.sessionController.acceptPrompt(next.request.sessionId);
      expect(await continued).toMatchObject({ status: 'started', receiptId: approved.receiptId });
      expect(next.request.sessionId).toBe(request.sessionId);
      expect(next.request.requestId).not.toBe(request.requestId);
      expect(f.store.db.prepare(`SELECT status,continuation_receipt_id AS receiptId FROM workbench_ceo_controlled_occurrences WHERE occurrence_id=?`)
        .get(occurrence.occurrenceId)).toMatchObject({ status: 'queued', receiptId: approved.receiptId });

      const continuationRoute = await f.runtime.request(next.agent, 2);
      await f.runtime.stream(next.agent, continuationRoute, () => (async function* () { yield 'synthetic continued CEO result'; })());
      expect(f.store.getNativeTextAuthorization(occurrence.handoffId)).toMatchObject({ authorizationId: nativeAuthorization.authorizationId,
        modelRequests: 1, maxModelRequests: 2 });
      expect(f.product.ceoControlledPatrol.getGrant(mother.grantId)).toMatchObject({ modelRequests: 2, dispatches: 0, patrols: 1 });
      expect(Number(f.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_ceo_controlled_occurrences WHERE grant_id=?')
        .get(mother.grantId).count)).toBe(1);
      const current = f.store.getHandoff(occurrence.handoffId);
      const completed = f.store.completeHandoffExecution(occurrence.handoffId, current.execution.sessionId,
        { summary: '合成 CEO 续作完成', metrics: [] }, current.execution.requestId);
      expect(completed.execution).toMatchObject({ status: 'completed', result: { summary: '合成 CEO 续作完成', metrics: [] } });
      expect(f.product.ceoControlledPatrol.reconcileOccurrence(occurrence.occurrenceId).occurrence.status).toBe('completed');
    } finally {
      f.sessionController.acceptPrompt();
      await replacementExecutor?.dispose();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 30000);

  it('rechecks the controlled mother grant atomically before recording prompt intent', async () => {
    const f = await fixture({ maxModelRequests: 3, allowArchiveExcerpts: true });
    try {
      const handoffId = f.handoff.id;
      const child = f.store.getNativeTextAuthorization(handoffId);
      const occurrenceId = randomUUID();
      const motherId = randomUUID();
      const scheduleId = 'synthetic-final-prompt-guard';
      const scheduledAt = new Date().toISOString();
      const scope = { allowArchiveExcerpts: true, archiveBindingId: 'synthetic-binding', archiveScopeDigest: child.archiveScopeDigest };
      const expiresAt = Date.now() + 60_000;
      f.store.db.prepare(`INSERT INTO workbench_ceo_controlled_grants
        (grant_id,project_name,card_id,agent_id,provider_id,model_id,model_selection_json,data_scope_json,data_scope_digest,
         expires_at,max_patrols,max_dispatches,max_model_requests,patrols,dispatches,model_requests,issued_by,issued_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,1,1,3,0,0,0,?,?)`).run(motherId, f.card.projectName, f.card.id, f.employee.id,
          child.provider, child.model, JSON.stringify(child.modelSelection), JSON.stringify(scope), 'a'.repeat(64), expiresAt,
          'synthetic-owner', new Date().toISOString());
      f.store.db.prepare(`INSERT INTO workbench_ceo_controlled_occurrences
        (occurrence_id,grant_id,project_name,schedule_id,scheduled_at,handoff_id,native_authorization_id,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'queued',?,?)`).run(occurrenceId, motherId, f.card.projectName, scheduleId, scheduledAt,
          handoffId, child.authorizationId, new Date().toISOString(), new Date().toISOString());
      const requestId = randomUUID();
      const sessionId = 'synthetic-controlled-session';
      f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_request_id=?,execution_session_id=? WHERE id=?`)
        .run(requestId, sessionId, handoffId);
      f.store.db.prepare(`INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES(?,'claimed',?)`)
        .run(handoffId, new Date().toISOString());

      expect(() => f.store.markHandoffPromptIntent(handoffId, requestId, sessionId, child.authorizationId)).not.toThrow();
      f.store.db.prepare(`UPDATE workbench_handoffs SET execution_prompt_intent_at=NULL,execution_prompt_intent_authorization_id=NULL,
        execution_prompt_intent_session_id=NULL,execution_prompt_intent_request_id=NULL WHERE id=?`).run(handoffId);
      f.store.db.prepare('UPDATE workbench_ceo_controlled_grants SET revoked_at=? WHERE grant_id=?')
        .run(new Date().toISOString(), motherId);

      expect(() => f.store.markHandoffPromptIntent(handoffId, requestId, sessionId, child.authorizationId))
        .toThrow('ceo-controlled-prompt-intent-authorization-invalid');
      expect(f.store.getHandoff(handoffId).execution.promptIntentAt).toBeNull();
    } finally {
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  });

  it('runs an Owner-authorized assigned child through the actual Native request projection and shared scheduler', async () => {
    const f = await fixture({ maxModelRequests: 1, allowArchiveExcerpts: false });
    const parentGate = { started: deferred(), release: deferred() };
    const childGate = { started: deferred(), release: deferred() };
    f.sessionController.setNextFollowGate(parentGate);
    f.sessionController.setNextFollowGate(childGate);
    f.executor.onHandoffTerminal = (handoffId) => f.product.onHandoffTerminal(handoffId);
    try {
      const reviewerTask = f.store.createHandoff({ requestId: randomUUID(), goal: '合成复核任务', cardId: f.card.id, agentId: f.employee.id });
      const reviewerGrantId = randomUUID();
      const timestamp = new Date().toISOString();
      f.store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
        (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,dispatches,max_model_requests,model_requests,status,created_at,updated_at)
        VALUES(?,?,?,?,?,1,0,1,0,'active',?,?)`).run(reviewerGrantId, f.handoff.id, 'synthetic-review-plan', '{}', Date.now() + 60_000,
          timestamp, timestamp);
      f.store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_tasks
        (request_id,handoff_id,root_handoff_id,grant_id,step_id,attempt,role,agent_id,status)
        VALUES(?,?,?,?,?,1,'reviewer',?,'running')`).run(randomUUID(), reviewerTask.id, f.handoff.id, reviewerGrantId,
          'synthetic-review-step', f.employee.id);
      expect(f.product.resolveAdditionalAgentContext({ handoff: reviewerTask, action: 'assigned-goal-task-control',
        actorId: f.employee.id, sessionId: 'synthetic-review-session', requestId: 'synthetic-review-request' })).toBeNull();
      f.store.db.prepare('DELETE FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').run(reviewerTask.id);
      f.store.db.prepare('DELETE FROM workbench_goal_workflow_continuations WHERE grant_id=?').run(reviewerGrantId);

      const plan = f.product.goalWorkflow.update({ handoffId: f.handoff.id, action: 'plan', steps: [
        { title: '受控子任务', acceptance: '返回可核验结果' },
      ] });
      const dispatched = f.product.goalWorkflow.update({ handoffId: f.handoff.id, action: 'dispatch',
        stepId: plan.steps[0].id, agentId: f.employee.id });
      const childId = dispatched.steps[0].childHandoffId;
      const childPreview = await f.product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: childId }]);
      const childGrant = await f.product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: childId,
        expectedPreviewDigest: childPreview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 1, allowArchiveExcerpts: false }]);
      await f.product.invokeOwnerAction('chooseManagedSessionForHandoff', [{ handoffId: childId, mode: 'new' }]);
      const controlInput = { parentHandoffId: f.handoff.id,
        childHandoffId: childId, expiresAt: Math.min(Date.now() + 5 * 60_000, f.grant.expiresAt, childGrant.expiresAt) };
      const revokedPreview = await f.product.invokeOwnerAction('previewAssignedTaskControl', [controlInput]);
      const revokedControl = await f.product.invokeOwnerAction('issueAssignedTaskControl', [{ ...controlInput,
        expiresAt: revokedPreview.expiresAt, expectedPreviewDigest: revokedPreview.previewDigest }]);
      expect(await f.product.invokeOwnerAction('revokeAssignedTaskControl', [{ controlId: revokedControl.controlId }]))
        .toMatchObject({ revoked: true });
      const controlPreview = await f.product.invokeOwnerAction('previewAssignedTaskControl', [controlInput]);
      const control = await f.product.invokeOwnerAction('issueAssignedTaskControl', [{ parentHandoffId: f.handoff.id,
        childHandoffId: childId, expiresAt: controlPreview.expiresAt, expectedPreviewDigest: controlPreview.previewDigest }]);

      const parentStarting = f.executor.start(f.handoff.id);
      const parentPrompt = await waitForPrompt(f, parentStarting);
      projectPromptRequest(f, parentPrompt.agent, parentPrompt.request);
      f.sessionController.acceptPrompt(parentPrompt.request.sessionId);
      await parentStarting;
      await parentGate.started.promise;
      const parentRoute = await f.runtime.request(parentPrompt.agent, 1);
      await f.runtime.stream(parentPrompt.agent, parentRoute, () => (async function* () { yield 'synthetic parent turn'; })());
      expect(f.authorizeNativeTaskRequest({ agent: parentPrompt.agent, handoffId: f.handoff.id,
        sessionId: parentPrompt.request.sessionId, requestId: parentPrompt.request.requestId })).toBe(true);
      expect(f.store.getNativeTextAuthorization(f.handoff.id).modelRequests).toBe(1);

      const tool = parentPrompt.agent.ctx.tools.get('workbench_control_assigned_goal_task', parentPrompt.agent);
      expect(tool).toBeDefined();
      await expect(f.runtime.agentRegistry.withInitiator(parentPrompt.agent, () => tool.execute(
        { operation: 'start', controlId: revokedControl.controlId }, { agent: parentPrompt.agent, name: tool.name })))
        .rejects.toThrow('assigned-task-control-not-startable');
      const queued = await f.runtime.agentRegistry.withInitiator(parentPrompt.agent, () => tool.execute(
        { operation: 'start', controlId: control.controlId }, { agent: parentPrompt.agent, name: tool.name }));
      expect(JSON.parse(queued.result)).toMatchObject({ controlId: control.controlId, handoffId: childId, queued: true });
      expect(f.sessionController.prompts).toHaveLength(1);
      expect(f.store.getHandoff(childId).execution).toMatchObject({ status: 'queued', queue: { state: 'queued' } });
      await expect(f.runtime.agentRegistry.withInitiator(parentPrompt.agent, () => tool.execute(
        { operation: 'start', controlId: control.controlId }, { agent: parentPrompt.agent, name: tool.name })))
        .rejects.toThrow('assigned-task-control-not-startable');
      expect(f.store.db.prepare('SELECT state FROM workbench_execution_queue WHERE handoff_id=?').get(childId).state).toBe('queued');
      expect(f.sessionController.prompts).toHaveLength(1);

      parentGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '父任务已提交子任务', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      const childPrompt = await f.sessionController.waitForPrompt((entry) => entry.request.sessionId !== parentPrompt.request.sessionId);
      projectPromptRequest(f, childPrompt.agent, childPrompt.request);
      f.sessionController.acceptPrompt(childPrompt.request.sessionId);
      await childGate.started.promise;
      const childRoute = await f.runtime.request(childPrompt.agent, 1);
      await f.runtime.stream(childPrompt.agent, childRoute, () => (async function* () { yield 'synthetic child turn'; })());
      expect(f.authorizeNativeTaskRequest({ agent: childPrompt.agent, handoffId: childId,
        sessionId: childPrompt.request.sessionId, requestId: childPrompt.request.requestId })).toBe(true);
      expect(f.store.getNativeTextAuthorization(childId).modelRequests).toBe(1);
      childGate.release.resolve({ frames: [
        { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: '受控子任务完成', metrics: [] }) }] } } } },
        { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
      ] });
      for (let attempt = 0; attempt < 60 && f.product.goalWorkflow.get(f.handoff.id).steps[0].status !== 'submitted'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.store.getHandoff(f.handoff.id).execution.status).toBe('completed');
      expect(f.store.getHandoff(childId).execution).toMatchObject({ status: 'completed', result: { summary: '受控子任务完成', metrics: [] } });
      expect(f.product.goalWorkflow.get(f.handoff.id).steps[0]).toMatchObject({ status: 'submitted', result: { summary: '受控子任务完成' } });
      expect(f.sessionController.createCount).toBe(2);
      expect(f.sessionController.prompts).toHaveLength(2);
    } finally {
      parentGate.release.resolve({ error: new Error('test cleanup') });
      childGate.release.resolve({ error: new Error('test cleanup') });
      f.sessionController.acceptPrompt();
      await f.executor.dispose(); await f.scheduler.dispose(); await f.toolGate.dispose(); await f.product.close();
    }
  }, 30_000);
});
