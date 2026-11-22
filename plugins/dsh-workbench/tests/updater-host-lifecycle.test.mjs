import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ events: [], failAt: null, updater: null, store: null, product: null, effects: [] }));

vi.mock('../src/host/runtime-sdk.mjs', () => ({ loadRuntimePackage: async (name) => {
  if (name === '@deepseek-ai/dsh-home-paths') return { dshHomePath: () => process.cwd() };
  if (name === '@deepseek-ai/dsh-typert-protocol') return {};
  if (name === '@deepseek-ai/dsh-llm') return { createUserMessage: (value) => value, boundContextSummary: (value) => value };
  if (name === '@deepseek-ai/dsh-tools') return { defineTool: (value) => value };
  throw new Error('unexpected-synthetic-runtime');
} }));
vi.mock('../src/host/store.mjs', () => ({ WorkbenchStore: class { constructor() { return fixture.store; } } }));
vi.mock('../src/host/plugin-updater.mjs', () => ({ createPluginUpdater: () => fixture.updater }));
vi.mock('../src/host/default-organization.mjs', () => ({ ensureDefaultOrganization() {
  if (fixture.failAt === 'organization') throw new Error('synthetic-organization-failure');
} }));
vi.mock('../src/host/desktop-product.mjs', () => ({ createDesktopProduct: async () => {
  if (fixture.failAt === 'product') throw new Error('synthetic-product-failure');
  return fixture.product;
} }));
vi.mock('../src/host/execution.mjs', () => ({
  HandoffExecutor: class { async dispose() { fixture.events.push('executor-closed'); } },
  createRecoveredReworkExecutionRunner: vi.fn(() => ({})),
}));
vi.mock('../src/host/remote-service.mjs', () => ({ createWorkbenchRemoteService: () => class { dispose() { fixture.events.push('service-closed'); } } }));
vi.mock('../src/host/session-tool-gate.mjs', () => ({ installOptionalWorkbenchSessionToolGate: () => ({ dispose() {} }) }));
vi.mock('../src/host/llm-request-scheduler.mjs', () => ({
  installWorkbenchLlmRequestScheduler: () => ({
    dispose() {},
    finalizeOpenUsage() { fixture.events.push('open-usage-finalized'); },
  }),
}));
vi.mock('../src/host/browser-bridge.mjs', () => ({ startBrowserBridge: async () => ({ enabled: false, close() {} }) }));
vi.mock('../src/host/mxc-fixed-contract-provider.mjs', () => ({ createMxcFixedContractProvider: () => ({}) }));
vi.mock('../src/host/os-isolation-runner.mjs', () => ({ createOsIsolationRunner: () => ({ getEnvironmentEvidence() { return null; } }),
  OS_RUNNER_ID: 'synthetic', OS_RUNNER_POLICY_SIGNATURE: 'synthetic', resolveOsExecutionPlan() {}, resolveOwnerGrantedProjectRoot() {} }));

import { apply } from '../src/host/index.mjs';

beforeEach(() => {
  fixture.events = [];
  fixture.effects = [];
  fixture.failAt = null;
  fixture.updater = {
    checkIfDue: vi.fn(async () => { fixture.events.push('automatic-check'); }),
    getState: () => ({ operationStatus: 'idle' }),
    close: vi.fn(async () => { fixture.events.push('updater-closed'); }),
  };
  fixture.store = { setModelTrialLlmRuntime() {}, clearModelTrialLlmRuntime() {},
    close: vi.fn(() => { fixture.events.push('store-closed'); }) };
  fixture.product = { contextGovernance: {},
    setDshSessionSettingsProvider: vi.fn(),
    attachRecoveredReworkRunner: vi.fn(),
    startCeoLifecyclePatrol: vi.fn(async () => { fixture.events.push('patrol-ready'); }),
    stopCeoLifecyclePatrol: vi.fn(async () => { fixture.events.push('patrol-stopping'); }),
    close: vi.fn(async () => { fixture.events.push('product-closed'); }),
  };
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected-network-request'); }));
});
afterEach(() => { expect(globalThis.fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });

function context() {
  return {
    agents: { currentInitiator() {}, get() {} }, sessionController: {},
    inject: () => ({ dispose() {} }),
    effect(callback) {
      fixture.events.push('disposer-registered');
      if (fixture.failAt === 'effect') throw new Error('synthetic-effect-failure');
      fixture.effects.push(callback);
    },
  };
}

it('starts the single automatic check only after Host setup and cleanup registration', async () => {
  const stop = await apply(context());
  try {
    expect(fixture.events.slice(0, 3)).toEqual(['patrol-ready', 'disposer-registered', 'automatic-check']);
    expect(fixture.updater.checkIfDue).toHaveBeenCalledOnce();
  } finally { await stop(); }
  expect(fixture.events.indexOf('updater-closed')).toBeLessThan(fixture.events.indexOf('store-closed'));
  expect(fixture.events.slice(-2)).toEqual(['open-usage-finalized', 'store-closed']);
  await fixture.effects[0]()();
  expect(fixture.updater.close).toHaveBeenCalledOnce();
  expect(fixture.store.close).toHaveBeenCalledOnce();
});

it.each(['organization', 'product', 'effect'])('closes updater on %s initialization failure without starting a check', async (failure) => {
  fixture.failAt = failure;
  await expect(apply(context())).rejects.toThrow(`synthetic-${failure}-failure`);
  expect(fixture.updater.checkIfDue).not.toHaveBeenCalled();
  expect(fixture.updater.close).toHaveBeenCalledOnce();
  expect(fixture.store.close).toHaveBeenCalledOnce();
  expect(fixture.events.indexOf('updater-closed')).toBeLessThan(fixture.events.indexOf('store-closed'));
});

it('stops patrol admission immediately and waits for updater shutdown before closing storage', async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const stop = await apply(context());
  fixture.updater.close = vi.fn(() => { fixture.events.push('updater-closing'); return pending; });
  const stopping = stop();
  try {
    expect(stop()).toBe(stopping);
    expect(fixture.effects[0]()()).toBe(stopping);
    expect(fixture.updater.close).toHaveBeenCalledOnce();
    expect(fixture.product.stopCeoLifecyclePatrol).toHaveBeenCalledOnce();
    expect(fixture.store.close).not.toHaveBeenCalled();
  } finally { release(); await stopping; }
  expect(fixture.store.close).toHaveBeenCalledOnce();
});

it('closes product and storage when another shutdown step fails', async () => {
  const stop = await apply(context());
  fixture.updater.close = vi.fn(async () => { throw new Error('synthetic-updater-close-failure'); });
  fixture.product.close = vi.fn(async () => { fixture.events.push('product-closed'); throw new Error('synthetic-product-close-failure'); });
  await expect(stop()).rejects.toThrow('synthetic-updater-close-failure');
  expect(fixture.events).toEqual(expect.arrayContaining(['executor-closed', 'service-closed', 'product-closed', 'store-closed']));
  expect(fixture.events.slice(-2)).toEqual(['open-usage-finalized', 'store-closed']);
  expect(fixture.store.close).toHaveBeenCalledOnce();
});
