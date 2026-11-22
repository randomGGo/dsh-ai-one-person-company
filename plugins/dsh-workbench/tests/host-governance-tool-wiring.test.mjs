import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const wiring = vi.hoisted(() => ({
  stateDir: '',
  store: null,
  product: null,
  executor: null,
  toolDefinitions: [],
  loadedPackages: [],
  guard: null,
  guardDisposed: false,
  productOptions: null,
  effects: [],
  llmRuntime: null,
  scheduleDispose: null,
}));

vi.mock('../src/host/runtime-sdk.mjs', () => ({
  loadRuntimePackage: vi.fn(async (name) => {
    wiring.loadedPackages.push(name);
    if (name === '@deepseek-ai/dsh-home-paths') return { dshHomePath: () => wiring.stateDir };
    if (name === '@deepseek-ai/dsh-typert-protocol') return {};
    if (name === '@deepseek-ai/dsh-llm') return { createUserMessage: (message) => message, boundContextSummary: (value) => value };
    if (name === '@deepseek-ai/dsh-tools') return { defineTool: (definition) => { wiring.toolDefinitions.push(definition); return definition; } };
    if (name === 'zod') {
      const chain = () => ({ int() { return this; }, min() { return this; }, max() { return this; }, nonnegative() { return this; }, nullable() { return this; }, strict() { return this; } });
      return { z: { object: chain, number: chain, string: chain, boolean: chain, enum: chain, array: chain } };
    }
    throw new Error(`unexpected-runtime-package:${name}`);
  }),
}));

vi.mock('../src/host/store.mjs', () => ({
  WorkbenchStore: class {
    constructor() { return wiring.store; }
  },
  subscribeSchedulerCapacity: () => () => {},
}));

vi.mock('../src/host/default-organization.mjs', () => ({ ensureDefaultOrganization() {} }));
vi.mock('../src/host/desktop-product.mjs', () => ({
  createDesktopProduct: vi.fn(async (options) => { wiring.productOptions = options; return wiring.product; }),
}));
vi.mock('../src/host/remote-service.mjs', () => ({
  createWorkbenchRemoteService: vi.fn(() => class {
    constructor(...args) { wiring.remoteArgs = args; }
    invokeBrowserBridge() {}
    dispose() {}
  }),
}));
vi.mock('../src/host/llm-request-scheduler.mjs', () => ({
  installWorkbenchLlmRequestScheduler: vi.fn(() => ({ dispose: vi.fn(), finalizeOpenUsage: vi.fn() })),
}));
vi.mock('../src/host/browser-bridge.mjs', () => ({ startBrowserBridge: vi.fn(async () => ({ enabled: false, close: vi.fn() })) }));

import { apply, inject } from '../src/host/index.mjs';

describe('Host governance tool wiring', () => {
  beforeEach(() => {
    wiring.stateDir = path.resolve(process.cwd(), '..', 'integration-evidence', `host-wiring-${Math.random().toString(16).slice(2)}`);
    wiring.toolDefinitions = [];
    wiring.loadedPackages = [];
    wiring.guard = null;
    wiring.guardDisposed = false;
    wiring.productOptions = null;
    wiring.effects = [];
    wiring.scheduleDispose = null;
    wiring.llmRuntime = {
      listProviders: vi.fn(() => [{ id: 'provider.example', name: 'Synthetic provider' }]),
      providerRetryPolicy: vi.fn(() => ({ maxRetries: 0 })), prepareCall: vi.fn(),
    };
    const sessionId = 'session-wiring';
    const handoff = {
      id: 'handoff-wiring', agentId: 'employee-wiring',
      snapshot: { agent: { id: 'employee-wiring' } },
      execution: { requestId: 'request-wiring', sessionId, status: 'running' },
    };
    wiring.store = {
      getHandoff: (id) => id === handoff.id ? handoff : null,
      listAgentSessionUsages: () => [{ taskId: handoff.id, requestId: handoff.execution.requestId, sessionId, employeeId: handoff.agentId, status: 'running' }],
      getEnabledAgentProfile: (id) => id === handoff.agentId ? { id } : null,
      isWorkbenchSession: (id) => id === sessionId,
      claimedHandoffIds: () => [],
      getExecutionSettings: () => ({ maxConcurrent: 1 }),
      setModelTrialLlmRuntime: vi.fn((runtime, capability) => { wiring.store.modelTrialLlmRuntime = runtime; wiring.store.modelTrialCapability = capability; }),
      clearModelTrialLlmRuntime: vi.fn((runtime, capability) => { if (wiring.store.modelTrialLlmRuntime === runtime) wiring.store.modelTrialLlmRuntime = null; if (wiring.store.modelTrialCapability === capability) wiring.store.modelTrialCapability = null; }),
      pauseQueuedExecutions() {},
      close: vi.fn(),
    };
    wiring.product = {
      contextGovernance: {
        get() {}, saveCheckpointAsAgent() {}, prepareRotationAsAgent() {}, readResumePacket() {},
      },
      resolveExecutionModel: async () => ({ source: 'dsh-default', selection: null }),
      attachExecutor(executor) { wiring.executor = executor; },
      attachRecoveredReworkRunner() {},
      setDshSessionSettingsProvider() {},
      async close() {},
    };
  });

  afterEach(() => {
    wiring.executor = null;
    if (wiring.stateDir.startsWith(path.resolve(process.cwd(), '..', 'integration-evidence') + path.sep)) fs.rmSync(wiring.stateDir, { recursive: true, force: true });
  });

  it('wires native request authorization through the registered session before reading its projection', async () => {
    expect(inject).toEqual(['typert', 'sessionController', 'agents']);
    const liveAgent = {
      id: 'session-wiring',
      session: { id: 'session-wiring', header: { sessionId: 'session-wiring' } },
      ctx: { tools: null },
    };
    const definitions = new Map();
    liveAgent.ctx.tools = {
      modeFor: () => 'native',
      register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get(name, agent) { return agent === liveAgent ? definitions.get(name) : undefined; },
    };
    const projectionReads = [];
    const projectionUnregisters = [];
    let disposeProjectionScope;
    let registeredAgent = liveAgent;
    const agents = { get: (id) => id === liveAgent.id ? registeredAgent : undefined, currentInitiator: () => liveAgent, withInitiator: (_agent, operation) => operation() };
    const ctx = {
      agents,
      on: vi.fn(() => () => {}),
      sessionController: { async create() {}, async prompt() {}, async *follow() {}, async page() {} },
      logger: { warn() {} },
      inject(dependencies, callback) {
        if (dependencies[0] === 'llm') {
          const disposeInjection = callback({ llm: wiring.llmRuntime });
          return { async dispose() { disposeInjection?.(); } };
        }
        if (dependencies[0] === 'sessionProjections') {
          const projectionState = {
            version: 3, turn: 1, turnStartSeq: 10, latestRequestId: 'request-wiring', userMessageSeq: 11,
            requestSource: 'turn-message', requestCount: 1, open: true, closed: false,
            ambiguous: false, forkInherited: false, forked: false, inheritedEventCount: 0,
            lastSeq: 11, invalidReason: null,
          };
          const disposeInjection = callback({ sessionProjections: {
            register: () => {
              const unregister = vi.fn();
              projectionUnregisters.push(unregister);
              return unregister;
            },
            stateOf: (session) => {
              projectionReads.push(session);
              const header = session.header;
              expect(header.sessionId).toBe('session-wiring');
              return projectionState;
            },
          } });
          let disposed = false;
          disposeProjectionScope = vi.fn(async () => {
            if (disposed) return;
            disposed = true;
            disposeInjection?.();
          });
          return { dispose: disposeProjectionScope };
        }
        if (dependencies[0] === 'schedule') {
          const disposeInjection = callback({ schedule: {} });
          return { async dispose() { await wiring.scheduleDispose?.(); disposeInjection?.(); } };
        }
        expect(dependencies).toEqual(['tools']);
        const disposeInjection = callback({ tools: { guard(fn) { wiring.guard = fn; return () => { wiring.guardDisposed = true; }; } }, on: () => () => {} });
        return { async dispose() { disposeInjection?.(); } };
      },
      effect(callback) { wiring.effects.push(callback); },
    };

    const stop = await apply(ctx);
    const executor = wiring.executor;
    expect(wiring.loadedPackages).toContain('@deepseek-ai/dsh-tools');
    expect(executor.contextGovernance).toBe(wiring.product.contextGovernance);
    expect(executor.contextGovernanceTools).toBeTruthy();
    expect(wiring.productOptions.resolveAgentContext).toBeTypeOf('function');
    expect(wiring.store.modelTrialLlmRuntime).toBe(wiring.llmRuntime);
    expect(wiring.store.modelTrialCapability.isAvailable).toBeTypeOf('function');
    expect(wiring.llmRuntime.listProviders).not.toHaveBeenCalled();

    const boundHandoff = wiring.store.getHandoff('handoff-wiring');
    boundHandoff.execution.promptIntentAt = '2026-11-18T00:00:00.000Z';
    boundHandoff.execution.promptIntentSessionId = 'session-wiring';
    boundHandoff.execution.promptIntentRequestId = 'request-wiring';
    expect(wiring.productOptions.resolveNativeTaskRequest({ handoffId: boundHandoff.id,
      sessionId: 'session-wiring', requestId: 'request-wiring' })).toBe(true);
    expect(wiring.productOptions.resolveNativeTaskRequest({ handoffId: boundHandoff.id,
      sessionId: 'unregistered-session', requestId: 'request-wiring' })).toBe(false);
    registeredAgent = { id: 'wrong-agent-id', session: liveAgent.session };
    expect(wiring.productOptions.resolveNativeTaskRequest({ handoffId: boundHandoff.id,
      sessionId: 'session-wiring', requestId: 'request-wiring' })).toBe(false);
    registeredAgent = liveAgent;
    expect(wiring.productOptions.resolveNativeTaskRequest({ handoffId: boundHandoff.id,
      sessionId: 'session-wiring', requestId: 'stale-request' })).toBe(false);
    expect(wiring.productOptions.resolveNativeTaskRequest({ handoffId: boundHandoff.id,
      sessionId: 'session-wiring', requestId: 'request-wiring', agent: { ...liveAgent } })).toBe(false);
    expect(projectionReads).toEqual([liveAgent.session]);

    const handoff = wiring.store.getHandoff('handoff-wiring');
    const disposeTools = executor.contextGovernanceTools.install(liveAgent, handoff.id, handoff.execution.requestId);
    expect(wiring.toolDefinitions).toHaveLength(2);
    const [saveDefinition] = [...definitions.values()];
    const exactExecution = { name: saveDefinition.name, agent: liveAgent };
    expect(wiring.guard(exactExecution)).toBeUndefined();
    expect(wiring.guard({ name: 'arbitrary-external-tool', agent: liveAgent })).toBe('workbench-session-tool-execution-disabled');
    disposeTools();
    expect(wiring.guard(exactExecution)).toBe('workbench-session-tool-execution-disabled');

    const trialCapability = wiring.store.modelTrialCapability;
    const disposeTrial = vi.spyOn(trialCapability, 'dispose');
    let releaseScheduleCleanup;
    wiring.scheduleDispose = () => new Promise((resolve) => { releaseScheduleCleanup = resolve; });
    const stopping = stop();
    await vi.waitFor(() => expect(releaseScheduleCleanup).toBeTypeOf('function'));
    expect(disposeTrial).toHaveBeenCalledOnce();
    releaseScheduleCleanup();
    await stopping;
    expect(stop()).toBe(stopping);
    expect(disposeProjectionScope).toHaveBeenCalledOnce();
    expect(projectionUnregisters).toHaveLength(2);
    for (const unregister of projectionUnregisters) expect(unregister).toHaveBeenCalledOnce();
    expect(wiring.productOptions.resolveNativeTaskRequest({ handoffId: boundHandoff.id,
      sessionId: 'session-wiring', requestId: 'request-wiring' })).toBe(false);
    expect(wiring.productOptions.getManagedSessionHistoryState('session-wiring')).toBeNull();
    expect(projectionReads).toEqual([liveAgent.session]);
    expect(wiring.store.modelTrialLlmRuntime).toBeNull();
    expect(wiring.store.clearModelTrialLlmRuntime).toHaveBeenCalledWith(wiring.llmRuntime, trialCapability);
    expect(wiring.guardDisposed).toBe(true);
    expect(wiring.store.close).toHaveBeenCalledOnce();
  });

  it('rebinds the real Host transport after same-runtime updates without reviving old work', async () => {
    const { WorkbenchStore: ActualWorkbenchStore } = await vi.importActual('../src/host/store.mjs');
    const store = new ActualWorkbenchStore(wiring.stateDir);
    wiring.store = store;
    const eventHandlers = new Map();
    let llmInjectionCallback;
    let activeLlmCleanup;
    let releaseScheduleCleanup;
    let streamCalls = 0;
    const retryPolicy = { maxRetries: 0 };
    const stream = vi.fn(async function* () { streamCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } }; });
    wiring.llmRuntime.prepareCall = vi.fn(async (config) => ({ config, adapterDefaults: {}, retryPolicy, stream }));
    const draft = store.saveLongTermModelContractDraft({
      supplierName: 'Synthetic test supplier', providerId: 'provider.example',
      chargePolicy: 'Synthetic test fixture only', retentionPolicy: 'Synthetic test fixture only',
    });

    const liveAgent = { id: 'session-wiring', session: { id: 'session-wiring' }, ctx: { tools: null } };
    const definitions = new Map();
    liveAgent.ctx.tools = {
      modeFor: () => 'native',
      register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get(name, agent) { return agent === liveAgent ? definitions.get(name) : undefined; },
    };
    const agents = { get: (id) => id === liveAgent.id ? liveAgent : undefined, currentInitiator: () => liveAgent, withInitiator: (_agent, operation) => operation() };
    const ctx = {
      agents,
      on(event, handler) { eventHandlers.set(event, handler); return () => eventHandlers.delete(event); },
      sessionController: { async create() {}, async prompt() {}, async *follow() {}, async page() {} },
      logger: { warn() {} },
      inject(dependencies, callback) {
        if (dependencies[0] === 'llm') {
          llmInjectionCallback = callback;
          activeLlmCleanup = callback({ llm: wiring.llmRuntime });
          return { async dispose() { activeLlmCleanup?.(); } };
        }
        if (dependencies[0] === 'sessionProjections') {
          const cleanup = callback({ register: () => () => {}, stateOf: () => null });
          return { async dispose() { cleanup?.(); } };
        }
        if (dependencies[0] === 'web') {
          const cleanup = callback({ web: {} });
          return { async dispose() { cleanup?.(); } };
        }
        if (dependencies[0] === 'schedule') {
          const cleanup = callback({ schedule: {} });
          return { async dispose() { await wiring.scheduleDispose?.(); cleanup?.(); } };
        }
        if (dependencies[0] === 'directoryPicker') {
          const cleanup = callback({ directoryPicker: {} });
          return { async dispose() { cleanup?.(); } };
        }
        expect(dependencies).toEqual(['tools']);
        const cleanup = callback({ tools: { guard(fn) { wiring.guard = fn; return () => { wiring.guardDisposed = true; }; } }, on: () => () => {} });
        return { async dispose() { cleanup?.(); } };
      },
      effect(callback) { wiring.effects.push(callback); },
    };

    const stop = await apply(ctx);
    try {
      const { createWorkbenchRemoteService: createRealRemoteService } = await vi.importActual('../src/host/remote-service.mjs');
      class RemoteBase { constructor(serviceContext) { this.ctx = serviceContext; } }
      const Service = createRealRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
      const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {}, wiring.product);
      const eventNames = ['llm/adapters-updated', 'loader/volatile-update', 'credentials/reference-updated', 'credentials/record-updated'];
      for (let index = 0; index < eventNames.length; index += 1) {
        let releasePrepare;
        wiring.llmRuntime.prepareCall.mockImplementationOnce((config) => new Promise((resolve) => {
          releasePrepare = () => resolve({ config, adapterDefaults: {}, retryPolicy, stream });
        }));
        const modelId = `model-rebind-${index}`;
        const pending = owner.prepareModelTrial({ providerId: 'provider.example', modelId, currency: 'USD', amountCeiling: '0.25', billingBasis: 'synthetic test only' });
        await vi.waitFor(() => expect(releasePrepare).toBeTypeOf('function'));
        const oldCapability = store.modelTrialCapability;
        eventHandlers.get(eventNames[index])();
        expect(store.modelTrialLlmRuntime).toBe(wiring.llmRuntime);
        expect(store.modelTrialCapability).not.toBe(oldCapability);
        releasePrepare();
        await expect(pending).rejects.toThrow('dsh-model-trial-runtime-stale');
        const saved = store.listModelTrialPreparations().find((preparation) => preparation.modelId === modelId);
        expect(saved).toMatchObject({ controlsMaterialized: false, requestSent: false });
        expect(streamCalls).toBe(0);

        const recovered = await owner.prepareModelTrial({ providerId: 'provider.example', modelId, currency: 'USD', amountCeiling: '0.25', billingBasis: 'synthetic test only' });
        expect(recovered.controlsMaterialized).toBe(true);
        store.confirmModelTrialConditions({ preparationId: recovered.id, expectedContractContentDigest: draft.contentDigest });
        expect(store.getModelTrialCostScope(recovered.id)).not.toBeNull();
        expect(store.getModelTrialTransportDiagnostic(recovered).blockers).toContain('trusted-fee-policy-unavailable-or-out-of-scope');
        expect(store.modelTrialCapability.isAvailable()).toBe(false);
        await expect(owner.runPreparedModelTrialOnce({ preparationId: recovered.id })).rejects.toThrow('model-trial-capability-unavailable');
        expect(streamCalls).toBe(0);
      }

      const previousCleanup = activeLlmCleanup;
      activeLlmCleanup = llmInjectionCallback({ llm: wiring.llmRuntime });
      const currentCapability = store.modelTrialCapability;
      previousCleanup?.();
      expect(store.modelTrialLlmRuntime).toBe(wiring.llmRuntime);
      expect(store.modelTrialCapability).toBe(currentCapability);

      const currentCleanup = activeLlmCleanup;
      const eventAfterCleanup = eventHandlers.get('llm/adapters-updated');
      currentCleanup?.();
      expect(store.modelTrialLlmRuntime).toBeNull();
      expect(store.modelTrialCapability).toBeNull();
      eventAfterCleanup?.();
      expect(store.modelTrialCapability).toBeNull();
      activeLlmCleanup = llmInjectionCallback({ llm: wiring.llmRuntime });
      expect(store.modelTrialLlmRuntime).toBe(wiring.llmRuntime);

      const staleEventHandler = eventHandlers.get('llm/adapters-updated');
      wiring.scheduleDispose = () => new Promise((resolve) => { releaseScheduleCleanup = resolve; });
      const stopping = stop();
      await vi.waitFor(() => expect(releaseScheduleCleanup).toBeTypeOf('function'));
      expect(store.modelTrialLlmRuntime).toBeNull();
      expect(store.modelTrialCapability).toBeNull();
      staleEventHandler?.();
      expect(store.modelTrialCapability).toBeNull();
      releaseScheduleCleanup();
      await stopping;
      expect(streamCalls).toBe(0);
    } finally {
      if (!store.closed) await stop();
    }
  });
});
