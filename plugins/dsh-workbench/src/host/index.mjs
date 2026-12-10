import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WorkbenchStore } from './store.mjs';
import { ensureDefaultOrganization } from './default-organization.mjs';
import { createWorkbenchRemoteService } from './remote-service.mjs';
import { HandoffExecutor, createRecoveredReworkExecutionRunner } from './execution.mjs';
import { loadRuntimePackage } from './runtime-sdk.mjs';
import { loadReviewerPublicKeys } from './review-verification.mjs';
import { installOptionalWorkbenchSessionToolGate } from './session-tool-gate.mjs';
import { installWorkbenchLlmRequestScheduler } from './llm-request-scheduler.mjs';
import { createDesktopProduct } from './desktop-product.mjs';
import { startBrowserBridge } from './browser-bridge.mjs';
import { createNativeTaskRequestProjection, authorizeCurrentNativeTaskRequest } from './native-task-request-identity.mjs';
import { createManagedSessionHistoryProjection } from './managed-session-history-projection.mjs';
import { createPublicTopicSearchRuntime } from './public-topic-search-runtime.mjs';
import { createOsIsolationRunner, OS_RUNNER_ID, OS_RUNNER_POLICY_SIGNATURE, resolveOsExecutionPlan, resolveOwnerGrantedProjectRoot } from './os-isolation-runner.mjs';
import { createMxcFixedContractProvider } from './mxc-fixed-contract-provider.mjs';
import { createDshModelTrialTransport } from './dsh-model-trial-transport.mjs';
import pluginPackage from '../../package.json' with { type: 'json' };
import releaseNotes from '../release/current.json' with { type: 'json' };
import { createPluginUpdater } from './plugin-updater.mjs';
import { installedPluginRoot } from '../../scripts/safe-start-layout.mjs';
import { createVersionQueryConversation } from './version-query-conversation.mjs';
import { assertOperatingSchemaReadyForLiveUpdate, createUpdateMaintenance, hasEnabledWorkbenchAutomation } from './update-maintenance.mjs';
import { readLiveUpdateHold } from '../shared/live-update-hold.mjs';
import { publishSafeStartHealth } from './safe-start-health.mjs';
import { createDshNativeSessionSettings, inspectDshSessionSettings } from './dsh-session-settings.mjs';
import { createNativeDshFileToolAccess } from './native-dsh-file-tools.mjs';
import { isNativeToolInvocation, isNativeToolScope } from './native-tool-scope.mjs';

export const inject = ['typert', 'sessionController', 'agents'];

export async function apply(ctx) {
  const [homePaths, protocol, llmRuntime, toolsRuntime, nativeExecutorRuntime] = await Promise.all([
    loadRuntimePackage('@deepseek-ai/dsh-home-paths'),
    loadRuntimePackage('@deepseek-ai/dsh-typert-protocol'),
    loadRuntimePackage('@deepseek-ai/dsh-llm'),
    loadRuntimePackage('@deepseek-ai/dsh-tools'),
    loadRuntimePackage('@deepseek-ai/dsh-tool-executor-native').catch(() => null),
  ]);
  if (typeof llmRuntime.createUserMessage !== 'function' || typeof llmRuntime.boundContextSummary !== 'function'
    || typeof ctx.agents?.currentInitiator !== 'function' || typeof ctx.agents?.get !== 'function') {
    throw new Error('dsh-agent-context-runtime-unavailable');
  }
  if (typeof toolsRuntime.defineTool !== 'function') throw new Error('dsh-governance-tool-runtime-unavailable');
  const NativeToolExecutor = nativeExecutorRuntime?.NativeToolExecutor;
  const hasNativeToolScope = (agent) => isNativeToolScope(agent, NativeToolExecutor);
  const hasNativeToolInvocation = (exec) => isNativeToolInvocation(exec, NativeToolExecutor);
  const stateDir = homePaths.dshHomePath('workbench');
  const initialMaintenanceId = readLiveUpdateHold(stateDir);
  if (initialMaintenanceId) {
    // A running update coordinator can restore plugin files but does not migrate the work database.
    const previousDatabase = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'), { readOnly: true });
    try { assertOperatingSchemaReadyForLiveUpdate(previousDatabase); }
    finally { previousDatabase.close(); }
  }
  const runningBuildTime = typeof __WORKBENCH_BUILT_AT__ === 'undefined' ? null : __WORKBENCH_BUILT_AT__;
  const updater = createPluginUpdater({ stateDir, pluginRoot: installedPluginRoot(import.meta.url),
    currentVersion: pluginPackage.version, dshCompatibility: releaseNotes.dshCompatibility,
    runningBuildTime, hostUrl: import.meta.url });
  let reviewers;
  try {
    reviewers = loadReviewerPublicKeys(process.env.DSH_WORKBENCH_REVIEWER_PUBLIC_KEYS);
  } catch {
    reviewers = new Map();
    console.warn('[dsh-workbench] invalid independent reviewer public-key configuration; independent review is disabled');
  }
  const store = new WorkbenchStore(stateDir, { reviewers, deferCeoStorage: Boolean(initialMaintenanceId) });
  const runtimeDir = process.argv[2];
  const provider = createMxcFixedContractProvider({ runtimeDir, stateDir, runnerPolicySignature: OS_RUNNER_POLICY_SIGNATURE });
  const osRunner = createOsIsolationRunner({
    provider,
    hostPlatform: process.platform,
    resolveProjectRoot: async (handoffId, _directories, proof) => resolveOwnerGrantedProjectRoot(store, handoffId, proof),
    assertCurrentAuthorization: (context) => {
      if (context?.phase === 'probe') {
        const current = store.getOsExecutionPreparedPlan(context.handoffId);
        if (!current || current.grantId !== context.grantId || current.permissionRequestId !== context.permissionRequestId
          || current.planDigest !== context.planDigest || current.scopeSignature !== context.scopeSignature) {
          throw new Error('os-execution-preflight-changed');
        }
        return current;
      }
      return store.assertExecutionIsolation(context);
    },
    recordLocalReceipt: (receipt) => store.recordOsActionLocalReceipt(receipt),
  });
  store.osExecutionPlanResolver = (scope, projectRoot) => resolveOsExecutionPlan(scope, { projectRoot, hostPlatform: process.platform });
  store.getOsExecutionEnvironmentEvidence = (planDigest) => osRunner.getEnvironmentEvidence(planDigest);
  try {
    if (initialMaintenanceId && hasEnabledWorkbenchAutomation(store.db)) throw new Error('workbench-live-update-automation-active');
    ensureDefaultOrganization(store);
  } catch (error) {
    await updater.close();
    store.close();
    throw error;
  }
  let product;
  let executor;
  let recoveredReworkRunner;
  let service;
  let toolGate;
  let llmRequestScheduler;
  let browserBridge;
  let scheduleInjection;
  let directoryPickerInjection;
  let projectionInjection;
  let modelTrialInjection;
  let modelTrialTransportCapability;
  let modelTrialBinding;
  let modelTrialBindingsClosed = false;
  const modelTrialInvalidationDisposers = [];
  let webInjection;
  let requestIdentityReady = false;
  let stateOfNativeTaskRequest = () => null;
  let stateOfManagedSessionHistory = () => null;
  function disposeModelTrialBinding(binding) {
    binding.capability?.dispose();
    store.clearModelTrialLlmRuntime(binding.llm, binding.capability);
    if (modelTrialBinding === binding) {
      modelTrialBinding = null;
      modelTrialTransportCapability = null;
    }
  }
  function closeModelTrialTransportBindings() {
    if (modelTrialBindingsClosed) return;
    modelTrialBindingsClosed = true;
    const binding = modelTrialBinding;
    if (binding) disposeModelTrialBinding(binding);
    else modelTrialTransportCapability?.dispose();
    modelTrialTransportCapability = null;
    for (const dispose of modelTrialInvalidationDisposers.splice(0)) { try { dispose(); } catch {} }
  }
  function refreshModelTrialTransportBinding() {
    const binding = modelTrialBinding;
    if (modelTrialBindingsClosed || !binding || !binding.capability
      || store.modelTrialLlmRuntime !== binding.llm || store.modelTrialCapability !== binding.capability) return;
    binding.capability.dispose();
    const capability = createDshModelTrialTransport({ store, llm: binding.llm });
    binding.capability = capability;
    modelTrialTransportCapability = capability;
    store.setModelTrialLlmRuntime(binding.llm, capability);
  }
  try {
    const sessionCwd = path.join(stateDir, 'sessions');
    fs.mkdirSync(sessionCwd, { recursive: true });
    try {
      for (const event of ['llm/adapters-updated', 'loader/volatile-update', 'credentials/reference-updated', 'credentials/record-updated']) {
        const dispose = ctx.on(event, refreshModelTrialTransportBinding);
        if (typeof dispose !== 'function') throw new Error('dsh-model-trial-invalidation-subscription-unavailable');
        modelTrialInvalidationDisposers.push(dispose);
      }
      modelTrialInjection = ctx.inject(['llm'], ({ llm }) => {
        if (modelTrialBindingsClosed) return;
        modelTrialTransportCapability?.dispose();
        const capability = createDshModelTrialTransport({ store, llm });
        const binding = { llm, capability };
        modelTrialBinding = binding;
        modelTrialTransportCapability = capability;
        store.setModelTrialLlmRuntime(llm, capability);
        return () => disposeModelTrialBinding(binding);
      });
    } catch {
      closeModelTrialTransportBindings();
      store.setModelTrialLlmRuntime(null, null);
    }
    const scopedRunners = Object.create(null);
    scopedRunners[OS_RUNNER_ID] = osRunner;
    const getSessionTitle = () => {
      try { return ctx.get('sessionTitle') ?? null; } catch { return null; }
    };
    try {
      const { z } = await loadRuntimePackage('zod');
      const projection = createNativeTaskRequestProjection({ z });
      const managedHistoryProjection = createManagedSessionHistoryProjection({ z });
      projectionInjection = ctx.inject(['sessionProjections'], ({ sessionProjections }) => {
        let unregister;
        let unregisterHistory;
        try {
          if (typeof sessionProjections?.register !== 'function' || typeof sessionProjections?.stateOf !== 'function') throw new Error('session-projection-runtime-unavailable');
          unregister = sessionProjections.register(projection);
          unregisterHistory = sessionProjections.register(managedHistoryProjection);
          stateOfNativeTaskRequest = (session) => sessionProjections.stateOf(session, projection.key);
          stateOfManagedSessionHistory = (session) => sessionProjections.stateOf(session, managedHistoryProjection.key);
          requestIdentityReady = true;
          return () => {
            requestIdentityReady = false;
            stateOfNativeTaskRequest = () => null;
            stateOfManagedSessionHistory = () => null;
            unregisterHistory?.();
            unregister?.();
          };
        } catch (error) {
          requestIdentityReady = false;
          for (const cleanup of [unregisterHistory, unregister]) {
            try { cleanup?.(); } catch {}
          }
          console.warn(`[dsh-workbench] Native request identity projection unavailable: ${error?.message ?? 'registration-failed'}`);
          return () => {};
        }
      });
    } catch (error) {
      console.warn(`[dsh-workbench] Native request identity projection unavailable: ${error?.message ?? 'runtime-unavailable'}`);
    }
    const authorizeNativeTaskRequest = ({ agent: suppliedAgent, handoffId, sessionId, requestId, turn } = {}) => {
      if (typeof sessionId !== 'string' || typeof ctx.agents?.get !== 'function') return false;
      const agent = ctx.agents.get(sessionId);
      if (!agent || agent.id !== sessionId || agent.session?.id !== sessionId
        || (suppliedAgent !== undefined && suppliedAgent !== agent)) return false;
      const handoff = store.getHandoff(handoffId);
      const execution = handoff?.execution;
      if (!handoff?.id || handoff.id !== handoffId || typeof requestId !== 'string' || !requestId.trim() || requestId.length > 120
        || !['starting', 'running'].includes(execution?.status) || execution.sessionId !== sessionId || execution.requestId !== requestId
        || typeof handoff.execution.promptIntentAt !== 'string' || !handoff.execution.promptIntentAt
        || execution.promptIntentSessionId !== sessionId || execution.promptIntentRequestId !== requestId) return false;
      const identity = authorizeCurrentNativeTaskRequest({ agent, agentRegistry: ctx.agents, handoff, sessionId, requestId,
        promptIntentAt: handoff?.execution?.promptIntentAt, projectionState: stateOfNativeTaskRequest(agent?.session) });
      return identity.authorized && (turn === undefined || identity.turn === turn);
    };
    const getModelCatalog = typeof ctx.sessionController?.modelCatalog === 'function'
      ? () => ctx.sessionController.modelCatalog() : undefined;
    const nativeSessionSettings = createDshNativeSessionSettings({ sessionController: ctx.sessionController,
      agentRegistry: ctx.agents, getService: (name) => ctx.get(name) });
    const maintenance = createUpdateMaintenance({ initialOperationId: readLiveUpdateHold(stateDir),
      readPersistentOperation: () => readLiveUpdateHold(stateDir),
      // The old coordinator verifies the base schema before it releases maintenance.
      prepareToResume: initialMaintenanceId ? () => store.initializeCeoStorage() : undefined,
      hasAutomaticActivity: () => product?.hasPendingAutomation?.() || hasEnabledWorkbenchAutomation(store.db) });
    product = await createDesktopProduct({ store, stateDir, resolveRuntimePackage: loadRuntimePackage,
      getModelCatalog, scopedRunners, agentRegistry: ctx.agents, defineTool: toolsRuntime.defineTool, hasNativeToolScope,
      nativeSessionSettings, updateMaintenance: maintenance,
      inspectOsExecutionScope: ({ handoffId }) => store.getOsExecutionPreparedPlan(handoffId),
      resolveOsExecutionEvidence: ({ proof }) => osRunner.getEnvironmentEvidence(proof?.planDigest) ?? null,
      sessionController: ctx.sessionController, sessionCwd,
      getManagedSessionHistoryState: (sessionId) => {
        const agent = typeof sessionId === 'string' ? ctx.agents.get(sessionId) : null;
        return agent?.id === sessionId && agent.session?.id === sessionId ? stateOfManagedSessionHistory(agent.session) : null;
      },
      resolveNativeTaskRequest: (input) => authorizeNativeTaskRequest(input),
      resolveAgentContext: (request) => recoveredReworkRunner?.resolveAgentContext(request) ?? executor?.resolveAgentContext?.(request),
      resolveCurrentAgentContext: (request) => executor?.resolveCurrentAgentContext?.(request) });
    product.setDshSessionSettingsProvider(() => inspectDshSessionSettings({
      sessionController: ctx.sessionController,
      getService: (name) => ctx.get(name),
    }));
    try {
      webInjection = ctx.inject(['web'], ({ web }) => {
        let active = true;
        let capability = null;
        void (async () => {
          try {
            const runtime = await loadRuntimePackage('@deepseek-ai/dsh-web-deepseek-api');
            if (!active) return;
            if (typeof runtime.DeepSeekSearchApiProvider !== 'function') throw new Error('deepseek-search-provider-export-unavailable');
            capability = createPublicTopicSearchRuntime({ web,
              DeepSeekSearchApiProvider: runtime.DeepSeekSearchApiProvider,
              readOwnerApprovedScope: (selector) => product?.readApprovedPublicTopicSearchScope?.(selector) ?? null });
            if (active) store.publicTopicSearchCapability = capability;
          } catch (error) {
            if (active) {
              store.publicTopicSearchCapability = null;
              console.warn(`[dsh-workbench] optional public topic search unavailable: ${error?.message ?? 'runtime-unavailable'}`);
            }
          }
        })();
        return () => {
          active = false;
          if (store.publicTopicSearchCapability === capability) store.publicTopicSearchCapability = null;
        };
      });
    } catch {
      store.publicTopicSearchCapability = null;
    }
    const executorOptions = { store, maintenance, sessionController: ctx.sessionController, cwd: sessionCwd, scopedRunners, nativeSessionSettings, getSessionTitle,
      agentRegistry: ctx.agents, createUserMessage: llmRuntime.createUserMessage, boundContextSummary: llmRuntime.boundContextSummary,
      getGoalWorkflowDecisionContext: (args) => product?.getGoalWorkflowDecisionContext?.(args) ?? null,
      assertManualFileExecutionReady: (handoffId) => product?.assertManualFileExecutionReady(handoffId),
      getGoalWorkflowTaskContext: (args) => product?.getGoalWorkflowTaskContext?.(args) ?? null,
      resolveExecutionModel: (...args) => product?.resolveExecutionModel?.(...args), contextGovernance: product.contextGovernance,
      additionalAgentTools: product.additionalAgentTools, resolveAdditionalAgentContext: product.resolveAdditionalAgentContext,
      authorizeHistoryRead: (args) => product.authorizeSessionHistoryRead?.(args) ?? null,
      authorizeSubagentDelegation: (args) => product.authorizeSubagentDelegation?.(args) ?? { authorized: false, reason: 'delegation-budget-service-unavailable' },
      authorizeNativeModelRoute: (args) => product.authorizeNativeModelRoute?.(args) ?? { authorized: false },
      verifyManagedSessionReuse: (args) => product.verifyManagedSessionReuse?.(args) ?? false,
      loadTaskMemoryForPrompt: (args) => product.loadTaskMemoryForPrompt?.(args) ?? null,
      authorizeNativeToolOperation: (args) => product.authorizeNativeToolOperation?.(args) ?? false,
      getNativeExecutionReadiness: () => ({ toolsReady: toolGate?.isReady?.() === true,
        modelHookReady: llmRequestScheduler?.isReady?.() === true,
        nativeAuthorizationReady: llmRequestScheduler?.isNativeAuthorizationReady?.() === true, requestIdentityReady }),
      authorizeNativeTaskRequest,
      onHandoffTerminal: (handoffId) => product?.onHandoffTerminal?.(handoffId),
      defineTool: toolsRuntime.defineTool, hasNativeToolScope, logger: ctx.logger };
    executor = new HandoffExecutor({ ...executorOptions, completeNativeExecutionResult: product.completeNativeExecutionResult });
    recoveredReworkRunner=createRecoveredReworkExecutionRunner(executorOptions);
    product.attachRecoveredReworkRunner(recoveredReworkRunner);
    product.attachExecutor?.(executor);
    const versionConversation = typeof NativeToolExecutor === 'function'
      ? createVersionQueryConversation({ ctx, stateDir, defineTool: toolsRuntime.defineTool,
        workspaceDirectory: homePaths.dshHomePath('AI 一人公司版本查询'),
        hasNativeToolScope, hasNativeToolInvocation,
        readUpdateState: () => ({ ...updater.getState(), maintenance: maintenance.status() }) })
      : null;
    const Service = createWorkbenchRemoteService(protocol);
    service = new Service(ctx, store, executor, product, updater, runningBuildTime, maintenance, versionConversation);
    try {
      scheduleInjection = ctx.inject(['schedule'], ({ schedule }) => {
        product?.setDshScheduleService?.(schedule);
      });
    } catch {
      product?.setDshScheduleService?.(null);
    }
    try {
      directoryPickerInjection = ctx.inject(['directoryPicker'], ({ directoryPicker }) => {
        product?.setArchiveDirectoryPicker?.(directoryPicker);
        product?.setExecutionProjectDirectoryPicker?.(directoryPicker);
        return () => {
          product?.setArchiveDirectoryPicker?.(null);
          product?.setExecutionProjectDirectoryPicker?.(null);
        };
      });
    } catch {
      product?.setArchiveDirectoryPicker?.(null);
    }
    const nativeDshFileToolAccess = createNativeDshFileToolAccess({ store, agentRegistry: ctx.agents,
      authorizeNativeTaskRequest, nativeSessionSettings,
      isNativeFileToolSummaryCurrent: (input) => product?.isNativeFileToolSummaryCurrent?.(input) ?? false,
      authorizeNativeFileTool: (input) => product?.authorizeNativeFileTool?.(input) ?? false,
      getWorkingDirectory: () => { try { return ctx.get('workingDirectory'); } catch { return null; } } });
    toolGate = installOptionalWorkbenchSessionToolGate(ctx, store, {
      allowTrustedInternal: (exec) => hasNativeToolInvocation(exec)
        && (recoveredReworkRunner?.allowsGovernanceToolExecution(exec) === true || executor?.allowsGovernanceToolExecution(exec) === true),
      isAdditionalManagedAgent: (agent, sessionId) => product?.isCeoScheduleIntakeAgent?.(agent, sessionId) ?? false,
      allowAdditionalTool: (exec) => hasNativeToolInvocation(exec) && product?.allowsCeoScheduleIntakeTool?.(exec) === true,
      allowNativeFileTool: (exec) => hasNativeToolInvocation(exec) && nativeDshFileToolAccess.allows(exec),
      preExecuteNativeFileTool: (exec) => hasNativeToolInvocation(exec) ? nativeDshFileToolAccess.preExecute(exec) : null,
      postExecuteNativeFileTool: nativeDshFileToolAccess.postExecute,
    });
    llmRequestScheduler = installWorkbenchLlmRequestScheduler(ctx, store, {
      isAdditionalManagedAgent: (agent, sessionId) => product?.isCeoScheduleIntakeAgent?.(agent, sessionId) ?? false,
      authorizeModelRequest: async ({ agent, options }, attemptId) => {
        const sessionId = agent?.session?.id;
        if (product?.isCeoScheduleIntakeAgent?.(agent, sessionId)) {
          return product.authorizeCeoScheduleIntakeModelRequest?.({ sessionId, provider: options?.provider, model: options?.model })
            ?? { authorized: false, covered: true };
        }
        const binding = store.getNativeModelRequestBinding(sessionId);
        if (!binding) return store.isNativeTextControlledSession(sessionId)
          ? { authorized: false, covered: true } : { authorized: true, covered: false };
        if (!authorizeNativeTaskRequest({ agent, handoffId: binding.handoffId, sessionId, requestId: binding.requestId })) {
          return { authorized: false, covered: true };
        }
        return product?.authorizeNativeModelRequest?.({ attemptId, sessionId, requestId: binding.requestId,
          provider: options?.provider, model: options?.model }) ?? { authorized: false, covered: true };
      },
      resolveVerifiedModelRoute: ({ agent }) => {
        const binding = store.getNativeModelRequestBinding(agent?.session?.id);
        if (!binding) return null;
        const authorization = store.getNativeTextAuthorization(binding.handoffId);
        if (!authorization || authorization.authorizationId !== binding.authorizationId || authorization.status !== 'active') return null;
        return { verified: true, provider: authorization.provider, model: authorization.model };
      },
    });
    product.setModelRequestStatusProvider?.(() => llmRequestScheduler?.diagnostics?.() ?? null);
    await product.startCeoLifecyclePatrol?.();
    product.startArchiveHealth?.();
    try {
      browserBridge = await startBrowserBridge({ stateDir, dispatch: (method, args) => service.invokeBrowserBridge(method, args) });
      service.sharedWorkspace = browserBridge.enabled;
    } catch {
      console.warn('[dsh-workbench] optional local browser bridge unavailable; DSH workbench remains available');
    }
  } catch (error) {
    try { await product?.closeRecoveredRework?.(); } catch {}
    closeModelTrialTransportBindings();
    for (const cleanup of [updater.close, directoryPickerInjection?.dispose?.bind(directoryPickerInjection), scheduleInjection?.dispose?.bind(scheduleInjection), webInjection?.dispose?.bind(webInjection), projectionInjection?.dispose?.bind(projectionInjection), modelTrialInjection?.dispose?.bind(modelTrialInjection), ...modelTrialInvalidationDisposers, browserBridge?.close?.bind(browserBridge), llmRequestScheduler?.dispose?.bind(llmRequestScheduler), toolGate?.dispose?.bind(toolGate), executor?.dispose?.bind(executor), service?.dispose?.bind(service), product?.close?.bind(product)]) {
      try { await cleanup?.(); } catch {}
    }
    llmRequestScheduler?.finalizeOpenUsage();
    store.close();
    throw error;
  }
  let stopped = false;
  let stopPromise;
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopped = true;
    let resolveStop;
    let rejectStop;
    stopPromise = new Promise((resolve, reject) => { resolveStop = resolve; rejectStop = reject; });
    stopResources().then(resolveStop, rejectStop);
    return stopPromise;
  };
  const stopResources = async () => {
    const failures = [];
    const closeResource = async (cleanup) => { try { await cleanup?.(); } catch (error) { failures.push(error); } };
    // Stop updater admission before waiting for its asynchronous drain.
    const updateClosing = closeResource(() => updater.close());
    await closeResource(() => product.stopCeoLifecyclePatrol?.());
    await closeResource(() => product.closeRecoveredRework?.());
    await closeResource(closeModelTrialTransportBindings);
    await updateClosing;
    for (const cleanup of [scheduleInjection?.dispose?.bind(scheduleInjection), directoryPickerInjection?.dispose?.bind(directoryPickerInjection),
      modelTrialInjection?.dispose?.bind(modelTrialInjection), ...modelTrialInvalidationDisposers.splice(0),
      webInjection?.dispose?.bind(webInjection), browserBridge?.close?.bind(browserBridge),
      llmRequestScheduler.dispose.bind(llmRequestScheduler), toolGate.dispose.bind(toolGate), executor.dispose.bind(executor),
      projectionInjection?.dispose?.bind(projectionInjection),
      service.dispose?.bind(service), product.close.bind(product),
      llmRequestScheduler.finalizeOpenUsage.bind(llmRequestScheduler), store.close.bind(store)]) await closeResource(cleanup);
    if (failures.length) throw failures[0];
  };
  try {
    ctx.effect(() => stop, 'dsh-workbench.store');
  } catch (error) {
    await stop();
    throw error;
  }
  if (!stopped) {
    try { publishSafeStartHealth({ stateDir, version: pluginPackage.version, dshCompatibility: releaseNotes.dshCompatibility, hostUrl: import.meta.url }); }
    catch { console.warn('[dsh-workbench] safe-start readiness receipt unavailable'); }
  }
  if (!stopped && !initialMaintenanceId) void updater.checkIfDue().catch((error) => {
    if (['closing', 'closed'].includes(updater.getState().operationStatus)) return;
    console.warn(`[dsh-workbench] update check failed: ${error?.message ?? 'unknown'}`);
  });
  return stop;
}
