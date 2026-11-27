import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { modelTrialConditionConfirmationInput, modelTrialConditionRevocationInput, modelTrialPreparationInput, modelTrialRunInput } from '../src/client/schemas.mjs';
import { LongTermServiceContractPanel, ModelTrialPanel, TodoPage } from '../src/client/WorkspacePages.jsx';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { MODEL_TRIAL_PROMPT, MODEL_TRIAL_PROMPT_ID, MODEL_TRIAL_ROUTE_ASSURANCE, modelTrialRequestPayload, prepareModelTrial } from '../src/shared/model-trial.mjs';
import { createDshModelTrialSender } from '../src/host/dsh-model-trial-sender.mjs';
import { createDshModelTrialTransport } from '../src/host/dsh-model-trial-transport.mjs';
import { evaluateModelTrialCostProof, modelTrialDigest } from '../src/host/dsh-model-trial-cost-proof.mjs';

function senderRequest() {
  const payload = modelTrialRequestPayload(input.providerId, input.modelId);
  return {
    providerId: input.providerId, modelId: input.modelId, routeAssurance: payload.routeAssurance,
    promptId: MODEL_TRIAL_PROMPT_ID, prompt: MODEL_TRIAL_PROMPT, requestCount: 1,
    config: payload.config, messages: payload.messages, tools: payload.tools,
    requestDigest: modelTrialDigest(payload), configDigest: modelTrialDigest(payload.config),
  };
}

function senderPolicy(attemptId) {
  const request = senderRequest();
  const now = Date.now();
  const retryPolicy = { maxRetries: 0 };
  return {
    attemptId, preparationId: `preparation.${attemptId}`, approvalId: `approval.${attemptId}`, quoteId: `quote.${attemptId}`,
    inputDigest: 'a'.repeat(64), providerId: input.providerId, modelId: input.modelId,
    currency: 'USD', amountCeiling: '0.25', quotedTotal: '0.25', requestCount: 1,
    approvalExpiresAt: now + 60_000, quoteExpiresAt: now + 60_000,
    forceSingleRequest: true, paidFallback: false, routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE,
    conditionConfirmationId: 'confirmation.synthetic.once', contractContentDigest: 'e'.repeat(64),
    requestDigest: request.requestDigest, configDigest: request.configDigest,
    costProofId: 'synthetic-policy', costProofVersion: '1', costProofDigest: 'f'.repeat(64), costPolicyValidUntil: now + 60_000,
    runtimeGeneration: 1, retryPolicyDigest: modelTrialDigest(retryPolicy), supplierName: 'Synthetic test supplier',
    destinationId: 'synthetic-destination', retentionPolicyDigest: 'e'.repeat(64),
  };
}
function createTestModelTrialSender(llm, { validateAttempt = () => true, recordTerminalReceipt = () => true } = {}) {
  return createDshModelTrialSender(llm, { validateAttempt, recordTerminalReceipt });
}

const temporary = [];
const stores = [];
const SYNTHETIC_POLICY_VALID_FROM = Date.now() - 1_000;
const SYNTHETIC_POLICY_VALID_UNTIL = Date.now() + 3_600_000;

function openStore(stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-model-trial-')), options = {}) {
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, options);
  stores.push(store);
  return { store, stateDir };
}

function closeStore(store) {
  const index = stores.indexOf(store);
  if (index >= 0) stores.splice(index, 1);
  if (!store.closed) store.close();
}

function ownerService(store, kind = 'owner') {
  class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
  const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
  return new Service({ invocation: { peer: { principal: { kind } } } }, store, {});
}

const input = {
  providerId: 'provider.example', modelId: 'model-v7.2', currency: 'USD',
  amountCeiling: '0.2500', billingBasis: '官方价格表 2026-11，人工登记待核验',
};

function acceptedReceipt(policy) {
  return {
    attemptId: policy.attemptId, preparationId: policy.preparationId, approvalId: policy.approvalId,
    quoteId: policy.quoteId, inputDigest: policy.inputDigest, providerId: policy.providerId, modelId: policy.modelId,
    accepted: true,
  };
}

function modelTrialCapability({ approval = {}, authorize = null, send = async (_request, policy) => acceptedReceipt(policy) } = {}) {
  let capturedScope;
  const calls = [];
  const policies = [];
  return {
    calls, policies,
    get capturedScope() { return capturedScope; },
    capability: {
      authorize(scope) {
        capturedScope = scope;
        if (authorize) return authorize(scope);
        return {
          approvalId: 'approval.synthetic.once', quoteId: 'quote.synthetic.once', preparationId: scope.preparationId, inputSignature: scope.inputSignature,
          providerId: scope.providerId, modelId: scope.modelId, currency: scope.currency, amountCeiling: scope.amountCeiling,
          quotedTotal: scope.amountCeiling, promptId: scope.promptId, prompt: scope.prompt, requestCount: 1,
          quoteTrusted: true, forceSingleRequest: true, paidFallback: false, routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE,
          requestDigest: scope.requestDigest, configDigest: scope.configDigest,
          costProofId: 'synthetic-policy', costProofVersion: '1', costProofDigest: 'f'.repeat(64), costPolicyValidUntil: Date.now() + 60_000,
          runtimeGeneration: 1, retryPolicyDigest: 'd'.repeat(64), supplierName: scope.supplierName,
          destinationId: 'synthetic-destination', retentionPolicyDigest: scope.contractContentDigest,
          approvalExpiresAt: Date.now() + 60_000, quoteExpiresAt: Date.now() + 60_000, ...approval,
        };
      },
      async send(request, policy) { calls.push(request); policies.push(policy); return send(request, policy); },
      isAvailable() { return true; }, validateApproval() { return true; }, isPolicyCurrent() { return true; },
    },
  };
}

function materializeTestModelTrialControls(store, preparationId) {
  const preparation = store.db.prepare('SELECT id, input_signature, provider_id, model_id, currency, amount_ceiling, billing_basis, request_digest, controls_materialized FROM workbench_model_trial_preparations WHERE id=?').get(preparationId);
  if (!preparation) throw new Error('test-model-trial-preparation-not-found');
  if (preparation.controls_materialized !== 1) {
    store.materializeModelTrialRequest(preparation.id, preparation.input_signature, preparation.request_digest,
      modelTrialRequestPayload(preparation.provider_id, preparation.model_id).config);
  }
  return preparation;
}

function ensureTrialConditionsConfirmed(store, preparationId) {
  const preparation = materializeTestModelTrialControls(store, preparationId);
  let draft = store.getLongTermModelContractDraft();
  if (!draft) draft = store.saveLongTermModelContractDraft({
    supplierName: 'Synthetic test supplier', providerId: preparation.provider_id,
    chargePolicy: 'Synthetic fixture only; not a quote', retentionPolicy: 'Synthetic fixture only; no real request data',
  });
  const existing = store.listModelTrialConditionConfirmations().find((item) => item.preparationId === preparationId
    && item.inputSignature === preparation.input_signature && item.providerId === preparation.provider_id
    && item.requestDigest === preparation.request_digest
    && item.contractContentDigest === draft.contentDigest && !item.revokedAt);
  return existing ?? store.confirmModelTrialConditions({ preparationId, expectedContractContentDigest: draft.contentDigest });
}

function syntheticCostProof(scope, overrides = {}) {
  const categories = ['input_tokens', 'output_tokens', 'reasoning_tokens', 'cache_read_tokens', 'cache_write_tokens', 'request_fee', 'image_inputs', 'tool_calls', 'external_lookup'];
  return {
    kind: 'verified-dsh-fee-policy', policyId: 'fixture.policy', version: '1', sourceDigest: 'a'.repeat(64),
    validFrom: SYNTHETIC_POLICY_VALID_FROM, validUntil: SYNTHETIC_POLICY_VALID_UNTIL,
    providerId: scope.providerId, modelId: scope.modelId, currency: scope.currency,
    supplierName: scope.supplierName, destinationId: 'synthetic-destination', retentionPolicyDigest: scope.contractContentDigest,
    requestDigest: scope.requestDigest, configDigest: scope.configDigest, retryPolicyDigest: modelTrialDigest({ maxRetries: 0 }),
    maxPromptBytes: Buffer.byteLength(MODEL_TRIAL_PROMPT), maxInputTokens: 1000, maxOutputTokens: scope.config.maxTokens,
    billableCategories: categories,
    chargeCoverage: categories.map((category) => ({ category, mode: 'rate', evidenceId: `fixture.${category}`, coveredBy: null })),
    charges: categories.map((category) => ({
      category,
      quantityMax: category === 'input_tokens' || category.startsWith('cache_') ? 1000
        : ['output_tokens', 'reasoning_tokens'].includes(category) ? scope.config.maxTokens : category === 'request_fee' ? 1 : 0,
      rateNumeratorMinor: '0', rateDenominator: '1',
    })),
    singleAttemptEvidenceId: 'fixture.single-attempt', noPaidFallbackEvidenceId: 'fixture.no-fallback',
    ...overrides,
  };
}

async function runConfirmedTrial(store, preparationId) {
  ensureTrialConditionsConfirmed(store, preparationId);
  return store.runPreparedModelTrialOnce(preparationId);
}

async function createInterruptedTrial() {
  const { store, stateDir } = openStore();
  const prepared = store.prepareModelTrial(input);
  ensureTrialConditionsConfirmed(store, prepared.id);
  let releaseSend;
  let transportPolicy;
  const capability = modelTrialCapability({
    approval: { approvalId: 'approval.synthetic.interrupted' },
    send: (_request, policy) => { transportPolicy = policy; return new Promise((resolve) => { releaseSend = resolve; }); },
  });
  store.modelTrialCapability = capability.capability;
  const pending = runConfirmedTrial(store, prepared.id);
  const databasePath = store.databasePath;
  closeStore(store);
  releaseSend({ accepted: true });
  await pending;
  return { stateDir, databasePath, prepared, transportPolicy };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('offline synthetic model trial preparation', () => {
  it('adds a table to an old database, freezes the exact synthetic trial, and persists same-parameter idempotence', async () => {
    const { store, stateDir } = openStore();
    const card = store.saveCard({ title: '既有合成卡片', projectName: '合成项目' });
    const agent = await store.createAgent({ name: '合成 Agent', projectName: '合成项目' });
    const handoff = store.createHandoff({ requestId: '58a22e57-a1a5-49d9-b004-6bf50c3f2791', goal: '既有保存记录', cardId: card.id, agentId: agent.id });
    const databasePath = store.databasePath;
    closeStore(store);
    const oldDb = new DatabaseSync(databasePath);
    oldDb.exec('DROP TABLE workbench_model_trial_preparations');
    oldDb.close();

    const migrated = new WorkbenchStore(stateDir);
    stores.push(migrated);
    expect(migrated.getCard(card.id).title).toBe('既有合成卡片');
    expect(migrated.getHandoff(handoff.id).goal).toBe('既有保存记录');
    expect(migrated.listModelTrialPreparations()).toEqual([]);
    const saved = migrated.prepareModelTrial(input);
    expect(saved).toMatchObject({
      providerId: input.providerId, modelId: input.modelId, currency: 'USD', amountCeiling: '0.25',
      billingBasis: input.billingBasis, billingBasisStatus: 'unverified', promptId: MODEL_TRIAL_PROMPT_ID,
      prompt: MODEL_TRIAL_PROMPT, requestCount: 1, status: 'preflight_blocked', requestSent: false,
      routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE, requestPayload: expect.objectContaining({ routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE }),
      blockers: [ { code: 'approval_missing' }, { code: 'cost_guard_unverified' } ],
    });
    expect(migrated.prepareModelTrial({ ...input, amountCeiling: '0.25' })).toEqual(saved);
    expect(migrated.prepareModelTrial({ ...input, modelId: 'different-model' }).id).not.toBe(saved.id);
    expect(migrated.listHandoffs()).toEqual([handoff]);
    expect(migrated.db.prepare('SELECT COUNT(*) AS count FROM workbench_execution_queue').get().count).toBe(0);
    closeStore(migrated);

    const reopened = new WorkbenchStore(stateDir);
    stores.push(reopened);
    expect(reopened.listModelTrialPreparations()).toHaveLength(2);
    expect(reopened.listModelTrialPreparations().find((record) => record.id === saved.id)).toEqual(saved);
    expect(reopened.getHandoff(handoff.id).execution.status).toBe('pending');
  });

  it('enforces the strict five-field RC5 DTO and owner-only write without an executor path', async () => {
    const { store } = openStore();
    const guest = ownerService(store, 'user');
    await expect(guest.prepareModelTrial(input)).rejects.toThrow('owner-required');
    const owner = ownerService(store);
    const dto = modelTrialPreparationInput();
    expect(dto.parse(input)).toEqual(input);
    expect(() => dto.parse({ ...input, prompt: '任意正文' })).toThrow();
    expect(() => dto.parse({ ...input, apiKey: 'secret' })).toThrow();
    for (const invalid of [
      { ...input, providerId: ' provider.example' },
      { ...input, modelId: 'model with alias' },
      { ...input, currency: 'usd' },
      { ...input, amountCeiling: '1e-4' },
      { ...input, amountCeiling: 0.25 },
      { ...input, billingBasis: ' ' },
    ]) expect(() => dto.parse(invalid)).toThrow();
    const record = await owner.prepareModelTrial(input);
    expect(await owner.prepareModelTrial({ ...input, amountCeiling: '0.25' })).toEqual(record);
    const zeroIntent = await owner.prepareModelTrial({ ...input, amountCeiling: '0', billingBasis: 'free' });
    expect(zeroIntent).toMatchObject({ amountCeiling: '0', billingBasisStatus: 'unverified', status: 'preflight_blocked', requestSent: false });
    expect(zeroIntent.blockers).toHaveLength(2);
    expect((await owner.getWorkspace()).modelTrialPreparations).toContainEqual(record);
    expect(store.listHandoffs()).toEqual([]);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_execution_queue').get().count).toBe(0);
  });

  it('exposes owner-only single-run RPC state and accepts only a saved preparation ID', async () => {
    const { store } = openStore();
    const prepared = store.prepareModelTrial(input);
    const guest = ownerService(store, 'user');
    await expect(guest.runPreparedModelTrialOnce({ preparationId: prepared.id })).rejects.toThrow('owner-required');
    const owner = ownerService(store);
    expect(await owner.getWorkspace()).toMatchObject({ modelTrialRunAvailable: false, modelTrialAttempts: [] });
    expect(() => modelTrialRunInput().parse({ preparationId: prepared.id, prompt: 'extra' })).toThrow();
    await expect(owner.runPreparedModelTrialOnce({ preparationId: prepared.id, extra: true })).rejects.toThrow('invalid-model-trial-run-request');
    await expect(owner.runPreparedModelTrialOnce({ preparationId: prepared.id })).rejects.toThrow('model-trial-capability-unavailable');
    expect(store.listModelTrialAttempts()).toEqual([]);
    const noCondition = modelTrialCapability();
    store.modelTrialCapability = noCondition.capability;
    await expect(store.runPreparedModelTrialOnce(prepared.id)).rejects.toThrow('model-trial-condition-confirmation-required');
    expect(noCondition.calls).toEqual([]);
    expect(store.listModelTrialAttempts()).toEqual([]);

    const controlled = openStore();
    const saved = controlled.store.prepareModelTrial(input);
    const testCap = modelTrialCapability();
    controlled.store.modelTrialCapability = testCap.capability;
    ensureTrialConditionsConfirmed(controlled.store, saved.id);
    const controlledOwner = ownerService(controlled.store);
    expect(await controlledOwner.getWorkspace()).toMatchObject({ modelTrialRunAvailable: true, modelTrialAttempts: [] });
    expect(modelTrialRunInput().parse({ preparationId: saved.id })).toEqual({ preparationId: saved.id });
    ensureTrialConditionsConfirmed(controlled.store, saved.id);
    const result = await controlledOwner.runPreparedModelTrialOnce({ preparationId: saved.id });
    expect(result).toEqual({ preparationId: saved.id, status: 'transport_accepted' });
    expect(testCap.calls).toHaveLength(1);
    expect(testCap.calls[0]).toMatchObject({ requestCount: 1 });
    expect(await controlledOwner.getWorkspace()).toMatchObject({
      modelTrialRunAvailable: true,
      modelTrialAttempts: [{ preparationId: saved.id, status: 'transport_accepted' }],
    });
    expect(controlled.store.listModelTrialPreparations().find(({ id }) => id === saved.id)).toMatchObject({ controlsMaterialized: true });
    expect(controlled.store.listModelTrialAttempts()[0]).toMatchObject({
      preparationId: saved.id, status: 'transport_accepted',
    });
  });

  it('reports only the exact RC5 provider route and keeps model, credentials, cost and send disabled', async () => {
    const { store } = openStore();
    const preparation = store.prepareModelTrial(input);
    const listModels = vi.fn();
    const resolveModel = vi.fn();
    const runtime = { listProviders: vi.fn(() => [{ id: input.providerId, name: 'Synthetic route' }]), listModels, resolveModel, prepareCall: vi.fn() };
    store.setModelTrialLlmRuntime(runtime);
    expect(store.getModelTrialTransportDiagnostic(preparation)).toEqual({
      preparationId: preparation.id, routeStatus: 'registered', modelStatus: 'not_checked', credentialStatus: 'not_checked',
      providerAdapterAttested: false, credentialBindingAttested: false, upstreamSingleAttemptVerified: false, paidFallbackDisabled: false,
      amountCeilingSupported: false, trustedCostReceiptSupported: false, sendAvailable: false,
      blockers: ['provider-adapter-identity-unattested', 'model-and-credential-binding-unverified', 'upstream-single-attempt-unverified',
        'paid-fallback-disable-unverified', 'amount-ceiling-unsupported', 'trusted-cost-receipt-unsupported'],
    });
    expect(runtime.listProviders).toHaveBeenCalledOnce();
    expect(listModels).not.toHaveBeenCalled();
    expect(resolveModel).not.toHaveBeenCalled();
    expect(store.modelTrialCapability).toBeNull();

    store.setModelTrialLlmRuntime({ listProviders: () => [{ id: 'other.provider', name: 'Synthetic route' }] });
    expect(store.getModelTrialTransportDiagnostic(preparation).routeStatus).toBe('not_registered');
    store.setModelTrialLlmRuntime({ listProviders: async () => [] });
    expect(store.getModelTrialTransportDiagnostic(preparation).routeStatus).toBe('unavailable');
    store.setModelTrialLlmRuntime({ listProviders() { throw new Error('synthetic registry failure'); } });
    expect(store.getModelTrialTransportDiagnostic(preparation).routeStatus).toBe('unavailable');
    const enabledSender = { listProviders: () => [{ id: input.providerId, name: 'Synthetic route' }], prepareCall: vi.fn() };
    store.setModelTrialLlmRuntime(enabledSender);
    await expect(store.runPreparedModelTrialOnce(preparation.id)).rejects.toThrow('model-trial-capability-unavailable');
    expect(enabledSender.prepareCall).not.toHaveBeenCalled();
    expect(store.hasModelTrialCapability()).toBe(false);
  });

  it('clears only the matching model trial runtime capability', () => {
    const { store } = openStore();
    const runtime = { listProviders() { return []; } };
    const oldCapability = {};
    const currentCapability = {};
    store.setModelTrialLlmRuntime(runtime, currentCapability);
    store.clearModelTrialLlmRuntime(runtime, oldCapability);
    expect(store.modelTrialLlmRuntime).toBe(runtime);
    expect(store.modelTrialCapability).toBe(currentCapability);
    store.clearModelTrialLlmRuntime(runtime, currentCapability);
    expect(store.modelTrialLlmRuntime).toBeNull();
    expect(store.modelTrialCapability).toBeNull();
  });

  it('binds one fixed prompt to one prepared DSH route and returns only a local terminal receipt', async () => {
    const request = senderRequest();
    const policy = senderPolicy('attempt.synthetic.once');
    const preparedConfig = request.config;
    const stream = vi.fn(async function* (options) {
      yield { type: 'text-delta', text: 'fixture-only reply' };
      yield { type: 'finish', reason: { kind: 'stop' } };
      expect(options.messages[0].content[0].text).toBe(MODEL_TRIAL_PROMPT);
      expect(options.tools).toEqual([]);
      expect(Object.isFrozen(options.messages)).toBe(true);
    });
    const prepared = { config: preparedConfig, retryPolicy: { maxRetries: 0 }, context: 128_000, systemPromptUpdate: false, toolUpdate: false, stream };
    const llm = { prepareCall: vi.fn(async (config) => {
      expect(config).toEqual(request.config);
      request.providerId = 'attacker.provider';
      request.prompt = 'attacker input';
      policy.providerId = 'attacker.provider';
      return prepared;
    }) };
    const validateAttempt = vi.fn(() => true);
    const sender = createTestModelTrialSender(llm, { validateAttempt });
    const expectedReceipt = {
      attemptId: policy.attemptId, preparationId: policy.preparationId, approvalId: policy.approvalId,
      quoteId: policy.quoteId, inputDigest: policy.inputDigest, providerId: policy.providerId, modelId: policy.modelId, accepted: true,
    };
    await expect(sender(request, policy)).resolves.toEqual({
      ...expectedReceipt,
    });
    expect(llm.prepareCall).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledOnce();
    expect(validateAttempt).toHaveBeenCalledTimes(2);
    expect(stream.mock.calls[0][0].provider).toBe(input.providerId);
    expect(stream.mock.calls[0][0].model).toBe(input.modelId);
    request.providerId = input.providerId;
    request.prompt = MODEL_TRIAL_PROMPT;
    policy.providerId = input.providerId;
    await expect(sender(request, policy)).rejects.toThrow('dsh-model-trial-attempt-already-consumed');
    expect(llm.prepareCall).toHaveBeenCalledOnce();
  });

  it('wires the real Host transport factory through Store approval, sender and durable local receipt, then reopens without resend', async () => {
    const { store, stateDir } = openStore();
    store.prepareModelTrial(input);
    const retryPolicy = { maxRetries: 0 };
    const stream = vi.fn(async function* (options) {
      if (options.stop !== undefined) throw new Error('Pi adapter rejects GenerateOptions.stop');
      expect(Object.hasOwn(options, 'stop')).toBe(false);
      expect(options.reasoningEffort).toBe('minimal');
      expect(options.messages[0].content[0].text).toBe(MODEL_TRIAL_PROMPT);
      expect(options.tools).toEqual([]);
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    const llm = {
      listProviders: () => [{ id: input.providerId, name: 'Synthetic DSH provider' }],
      providerRetryPolicy: () => retryPolicy,
      prepareCall: vi.fn(async (config) => {
        expect(Object.hasOwn(config, 'stop')).toBe(false);
        const materialized = config.reasoningEffort === undefined ? { ...config, reasoningEffort: 'minimal' } : config;
        return { config: materialized, adapterDefaults: config.reasoningEffort === undefined ? { reasoningEffort: true } : {},
          retryPolicy, context: 128_000, systemPromptUpdate: false, toolUpdate: false, stream };
      }),
    };
    const capability = createDshModelTrialTransport({ store, llm, resolveCostProof: (scope) => syntheticCostProof(scope) });
    store.setModelTrialLlmRuntime(llm, capability);
    const preparedTrial = await ownerService(store).prepareModelTrial(input);
    ensureTrialConditionsConfirmed(store, preparedTrial.id);
    const validateAttempt = vi.spyOn(store, 'validateModelTrialSenderAttempt');
    const recordTerminalReceipt = vi.spyOn(store, 'recordModelTrialTerminalReceipt');
    expect(store.hasModelTrialCapability()).toBe(true);
    expect(preparedTrial.controlsMaterialized).toBe(true);
    expect(preparedTrial.config.reasoningEffort).toBe('minimal');
    expect(Object.hasOwn(preparedTrial.config, 'stop')).toBe(false);
    expect(preparedTrial.requestDigest).toBe(modelTrialDigest(preparedTrial.requestPayload));
    expect(preparedTrial.requestPayload.config).toEqual(preparedTrial.config);
    await expect(runConfirmedTrial(store, preparedTrial.id)).resolves.toMatchObject({ status: 'transport_accepted' });
    expect(llm.prepareCall).toHaveBeenCalledTimes(2);
    expect(stream).toHaveBeenCalledOnce();
    expect(validateAttempt).toHaveBeenCalled();
    expect(recordTerminalReceipt).toHaveBeenCalledOnce();
    const receipt = store.getModelTrialTerminalReceipt(preparedTrial.id);
    expect(receipt).toMatchObject({ routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE, terminalKind: 'stop' });

    // Model a process exit after the local receipt was committed but before attempt settlement.
    store.db.prepare("UPDATE workbench_model_trial_attempts SET status='outcome_unknown' WHERE preparation_id=?").run(preparedTrial.id);
    closeStore(store);
    const reopened = openStore(stateDir).store;
    const owner = ownerService(reopened);
    expect(reopened.hasModelTrialReconciliationCapability()).toBe(true);
    expect(reopened.hasModelTrialCapability()).toBe(false);
    expect((await owner.getWorkspace()).modelTrialReconcileAvailable).toBe(true);
    await expect(owner.reconcileModelTrialAttempt({ preparationId: preparedTrial.id })).resolves.toEqual({
      preparationId: preparedTrial.id, status: 'transport_accepted',
    });
    expect(llm.prepareCall).toHaveBeenCalledTimes(2);
    expect(stream).toHaveBeenCalledOnce();
    expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_reconciliation_audit').get().count).toBe(1);
  });

  it('refreshes controls from the canonical Owner seed after the model changes its supported reasoning default', async () => {
    const { store } = openStore();
    const retryPolicy = { maxRetries: 0 };
    let reasoning = { efforts: ['minimal'], defaultEffort: 'minimal' };
    const stream = vi.fn(async function* (options) {
      expect(options.reasoningEffort).toBe('xhigh');
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    const llm = {
      listProviders: () => [{ id: input.providerId, name: 'Synthetic DSH provider' }],
      providerRetryPolicy: () => retryPolicy,
      prepareCall: vi.fn(async (config) => {
        const supported = reasoning.efforts.map((id) => ({ id }));
        const requested = config.reasoningEffort;
        const effective = requested ?? reasoning.defaultEffort;
        if (effective !== undefined && !supported.some((effort) => effort.id === effective)) {
          throw new Error('UNSUPPORTED_REASONING_EFFORT');
        }
        return {
          config: effective === undefined || requested === effective ? config : { ...config, reasoningEffort: effective },
          adapterDefaults: requested === undefined && effective !== undefined ? { reasoningEffort: true } : {},
          retryPolicy, stream,
        };
      }),
    };
    const capability = createDshModelTrialTransport({ store, llm, resolveCostProof: (scope) => syntheticCostProof(scope) });
    store.setModelTrialLlmRuntime(llm, capability);
    const owner = ownerService(store);
    const first = await owner.prepareModelTrial(input);
    expect(first.config.reasoningEffort).toBe('minimal');
    const confirmation = ensureTrialConditionsConfirmed(store, first.id);

    reasoning = { efforts: ['xhigh', 'max'], defaultEffort: 'xhigh' };
    const refreshed = await owner.prepareModelTrial(input);
    expect(refreshed.id).toBe(first.id);
    expect(refreshed.config.reasoningEffort).toBe('xhigh');
    expect(refreshed.requestDigest).not.toBe(first.requestDigest);
    expect(store.listModelTrialConditionConfirmations().find(({ id }) => id === confirmation.id).revokedAt).toBeTruthy();
    await expect(runConfirmedTrial(store, refreshed.id)).resolves.toMatchObject({ status: 'transport_accepted' });
    expect(stream).toHaveBeenCalledOnce();
    expect(store.listModelTrialAttempts()[0].status).toBe('transport_accepted');
    const consumedDigest = store.listModelTrialPreparations().find(({ id }) => id === refreshed.id).requestDigest;
    const prepareCalls = llm.prepareCall.mock.calls.length;
    reasoning = { efforts: ['max'], defaultEffort: 'max' };
    await expect(owner.prepareModelTrial(input)).rejects.toThrow('dsh-model-trial-preparation-consumed');
    expect(llm.prepareCall).toHaveBeenCalledTimes(prepareCalls);
    expect(store.listModelTrialPreparations().find(({ id }) => id === refreshed.id).requestDigest).toBe(consumedDigest);
    expect(store.listModelTrialAttempts()[0].status).toBe('transport_accepted');
  });

  it('freezes exact model-supported controls on the Owner action and rejects invalid or stale materialization', async () => {
    const retryPolicy = { maxRetries: 0 };
    for (const mode of ['no-reasoning', 'explicit-reasoning', 'invalid-reasoning', 'expanded-max-tokens', 'changed-temperature', 'runtime-replaced']) {
      const { store } = openStore();
      const stream = async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; };
      let release;
      const llm = {
        listProviders: () => [{ id: input.providerId, name: 'Synthetic DSH provider' }],
        providerRetryPolicy: () => retryPolicy,
        prepareCall: vi.fn((config) => {
          if (mode === 'runtime-replaced') return new Promise((resolve) => { release = () => resolve({ config, retryPolicy, stream }); });
          if (mode === 'explicit-reasoning') return Promise.resolve({ config: { ...config, reasoningEffort: 'low' }, retryPolicy, stream });
          if (mode === 'invalid-reasoning') return Promise.reject(new Error('UNSUPPORTED_REASONING_EFFORT'));
          if (mode === 'expanded-max-tokens') return Promise.resolve({ config: { ...config, maxTokens: config.maxTokens + 1 }, retryPolicy, stream });
          if (mode === 'changed-temperature') return Promise.resolve({ config: { ...config, temperature: config.temperature + 0.1 }, retryPolicy, stream });
          return Promise.resolve({ config, retryPolicy, stream });
        }),
      };
      const capability = createDshModelTrialTransport({ store, llm });
      store.setModelTrialLlmRuntime(llm, capability);
      const owner = ownerService(store);
      if (mode === 'runtime-replaced') {
        const pending = owner.prepareModelTrial(input);
        await vi.waitFor(() => expect(llm.prepareCall).toHaveBeenCalledOnce());
        store.invalidateModelTrialTransport();
        release();
        await expect(pending).rejects.toThrow('dsh-model-trial-runtime-stale');
        expect(store.listModelTrialPreparations()[0].controlsMaterialized).toBe(false);
      } else if (mode === 'invalid-reasoning') {
        await expect(owner.prepareModelTrial(input)).rejects.toThrow('UNSUPPORTED_REASONING_EFFORT');
        expect(store.listModelTrialPreparations()[0].controlsMaterialized).toBe(false);
      } else if (mode === 'expanded-max-tokens' || mode === 'changed-temperature') {
        await expect(owner.prepareModelTrial(input)).rejects.toThrow('model-trial-fixed-controls-changed');
        expect(store.listModelTrialPreparations()[0].controlsMaterialized).toBe(false);
      } else {
        const preparation = await owner.prepareModelTrial(input);
        expect(preparation.controlsMaterialized).toBe(true);
        expect(Object.hasOwn(preparation.config, 'reasoningEffort')).toBe(mode === 'explicit-reasoning');
        if (mode === 'explicit-reasoning') expect(preparation.config.reasoningEffort).toBe('low');
        expect(preparation.requestDigest).toBe(modelTrialDigest(preparation.requestPayload));
      }
    }
  });

  it('revokes the prior service-condition confirmation when materialized controls change', () => {
    const { store } = openStore();
    const preparation = store.prepareModelTrial(input);
    materializeTestModelTrialControls(store, preparation.id);
    const confirmation = ensureTrialConditionsConfirmed(store, preparation.id);
    const current = store.db.prepare('SELECT * FROM workbench_model_trial_preparations WHERE id=?').get(preparation.id);
    const config = { ...modelTrialRequestPayload(input.providerId, input.modelId).config, reasoningEffort: 'medium' };
    const updated = store.materializeModelTrialRequest(preparation.id, current.input_signature, current.request_digest, config);
    expect(updated.requestDigest).not.toBe(current.request_digest);
    expect(store.listModelTrialConditionConfirmations().find(({ id }) => id === confirmation.id).revokedAt).toBeTruthy();
  });

  it.skipIf(!process.env.DSH_WORKBENCH_TEST_RC5_ROOT)('runs the factory and Store through the fixed RC5 runtime with a synthetic adapter, persists receipt, and blocks production default policy', async () => {
    const rc5Root = path.resolve(process.env.DSH_WORKBENCH_TEST_RC5_ROOT);
    const packagePath = path.join(rc5Root, 'node_modules', '@deepseek-ai', 'dsh-llm', 'package.json');
    expect(JSON.parse(fs.readFileSync(packagePath, 'utf8')).version).toBe('0.2.1-rc.5');
    const cordisUrl = pathToFileURL(path.join(rc5Root, 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js')).href;
    const llmUrl = pathToFileURL(path.join(rc5Root, 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js')).href;
    const { Context: Rc5Context } = await import(cordisUrl);
    const { default: Rc5LlmRuntime, LlmAdapter: Rc5LlmAdapter } = await import(llmUrl);
    const { store, stateDir } = openStore();
    const rc5Context = new Rc5Context();
    await rc5Context.plugin(Rc5LlmRuntime);
    const llm = rc5Context.llm;
    const providerId = 'fixture.rc5.store-chain';
    const modelId = input.modelId;
    const requestOptions = [];
    class StoreChainAdapter extends Rc5LlmAdapter {
      providerInfo(provider) { return { id: provider, name: 'Synthetic Store-chain adapter' }; }
      async resolveModel(provider, model) {
        return { provider, id: model, name: 'Synthetic Store-chain model', context: { contextWindow: 128_000 },
          systemPromptUpdate: 'in-history', toolUpdate: 'addition-only' };
      }
      async *stream(options) {
        requestOptions.push(options);
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
    llm.registerAdapter([providerId], new StoreChainAdapter());
    const actualRetryPolicy = llm.providerRetryPolicy(providerId);
    const prepareCall = vi.spyOn(llm, 'prepareCall');
    const validateAttempt = vi.spyOn(store, 'validateModelTrialSenderAttempt');
    const recordTerminalReceipt = vi.spyOn(store, 'recordModelTrialTerminalReceipt');
    const capability = createDshModelTrialTransport({ store, llm, resolveCostProof: (scope) => syntheticCostProof(scope, {
      providerId: scope.providerId, modelId: scope.modelId, retryPolicyDigest: modelTrialDigest(actualRetryPolicy),
    }) });
    store.setModelTrialLlmRuntime(llm, capability);
    const rc5Preparation = store.prepareModelTrial({ ...input, providerId });
    ensureTrialConditionsConfirmed(store, rc5Preparation.id);
    await expect(runConfirmedTrial(store, rc5Preparation.id)).resolves.toMatchObject({ status: 'transport_accepted' });
    expect(prepareCall).toHaveBeenCalledOnce();
    expect(validateAttempt).toHaveBeenCalled();
    expect(recordTerminalReceipt).toHaveBeenCalledOnce();
    expect(requestOptions).toHaveLength(1);
    expect(requestOptions[0].messages[0].content[0].text).toBe(MODEL_TRIAL_PROMPT);
    expect(requestOptions[0].tools).toEqual([]);
    expect(store.getModelTrialTerminalReceipt(rc5Preparation.id)).toMatchObject({ terminalKind: 'stop', routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE });

    store.db.prepare("UPDATE workbench_model_trial_attempts SET status='outcome_unknown' WHERE preparation_id=?").run(rc5Preparation.id);
    closeStore(store);
    const reopened = openStore(stateDir).store;
    await expect(ownerService(reopened).reconcileModelTrialAttempt({ preparationId: rc5Preparation.id })).resolves.toEqual({
      preparationId: rc5Preparation.id, status: 'transport_accepted',
    });
    expect(prepareCall).toHaveBeenCalledOnce();
    expect(requestOptions).toHaveLength(1);

    const blockedPreparation = reopened.prepareModelTrial({ ...input, providerId, modelId: `${modelId}-default-policy-blocked` });
    ensureTrialConditionsConfirmed(reopened, blockedPreparation.id);
    const productionDefault = createDshModelTrialTransport({ store: reopened, llm });
    reopened.setModelTrialLlmRuntime(llm, productionDefault);
    expect(reopened.hasModelTrialCapability()).toBe(false);
    await expect(reopened.runPreparedModelTrialOnce(blockedPreparation.id)).rejects.toThrow('model-trial-capability-unavailable');
    expect(prepareCall).toHaveBeenCalledOnce();
    expect(requestOptions).toHaveLength(1);
    await rc5Context.fiber.dispose();
  });

  it('blocks missing, expired, invalid quantity and incomplete cost proof before any SDK call', async () => {
    for (const mode of ['missing', 'expired', 'low-input', 'missing-reasoning-cache', 'unknown-category', 'unknown-currency', 'revoked', 'provider-scope', 'stored-payload-tamper']) {
      const { store } = openStore();
      const preparedTrial = store.prepareModelTrial(mode === 'unknown-currency' ? { ...input, currency: 'EUR' } : input);
      const confirmation = ensureTrialConditionsConfirmed(store, preparedTrial.id);
      if (mode === 'revoked') store.revokeModelTrialConditionConfirmation({ confirmationId: confirmation.id });
      if (mode === 'stored-payload-tamper') {
        const row = store.db.prepare('SELECT request_payload_json FROM workbench_model_trial_preparations WHERE id=?').get(preparedTrial.id);
        const tampered = JSON.parse(row.request_payload_json);
        tampered.messages.push({ role: 'user', content: [{ type: 'text', text: 'second synthetic message' }] });
        store.db.prepare('UPDATE workbench_model_trial_preparations SET request_payload_json=?,request_digest=? WHERE id=?')
          .run(JSON.stringify(tampered), modelTrialDigest(tampered), preparedTrial.id);
      }
      let prepareCalls = 0;
      let streamCalls = 0;
      const retryPolicy = { maxRetries: 0 };
      const llm = {
        listProviders: () => [{ id: input.providerId, name: 'Synthetic DSH provider' }],
        providerRetryPolicy: () => retryPolicy,
        prepareCall: async (config) => { prepareCalls += 1; return { config, retryPolicy, stream: async function* () { streamCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } }; } }; },
      };
      const capability = createDshModelTrialTransport({ store, llm, resolveCostProof: (scope) => {
        if (mode === 'missing') return { kind: 'blocked', code: 'missing' };
        const proof = syntheticCostProof(scope);
        if (mode === 'expired') proof.validUntil = Date.now() - 1;
        if (mode === 'low-input') proof.charges.find((charge) => charge.category === 'input_tokens').quantityMax = 999;
        if (mode === 'unknown-category') {
          proof.billableCategories.push('surprise_fee');
          proof.charges.push({ category: 'surprise_fee', quantityMax: 1, rateNumeratorMinor: '1', rateDenominator: '1' });
        }
        if (mode === 'provider-scope') proof.providerId = 'other.provider';
        if (mode === 'missing-reasoning-cache') {
          proof.billableCategories = proof.billableCategories.filter((category) => category !== 'reasoning_tokens' && !category.startsWith('cache_'));
          proof.charges = proof.charges.filter((charge) => charge.category !== 'reasoning_tokens' && !charge.category.startsWith('cache_'));
        }
        return proof;
      } });
      store.setModelTrialLlmRuntime(llm, capability);
      expect(store.hasModelTrialCapability(), mode).toBe(false);
      await expect(store.runPreparedModelTrialOnce(preparedTrial.id), mode).rejects.toThrow('model-trial-capability-unavailable');
      expect(prepareCalls, mode).toBe(0);
      expect(streamCalls, mode).toBe(0);
    }
  });

  it('keeps the production default fee resolver blocked with zero SDK calls', async () => {
    const { store } = openStore();
    const preparedTrial = store.prepareModelTrial(input);
    ensureTrialConditionsConfirmed(store, preparedTrial.id);
    let prepareCalls = 0;
    let streamCalls = 0;
    const retryPolicy = { maxRetries: 0 };
    const llm = {
      listProviders: () => [{ id: input.providerId, name: 'Synthetic DSH provider' }],
      providerRetryPolicy: () => retryPolicy,
      prepareCall: async (config) => {
        prepareCalls += 1;
        return { config, retryPolicy, stream: async function* () { streamCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } }; } };
      },
    };
    const capability = createDshModelTrialTransport({ store, llm });
    store.setModelTrialLlmRuntime(llm, capability);

    expect(store.getModelTrialTransportDiagnostic(preparedTrial).blockers).toContain('trusted-fee-policy-unavailable-or-out-of-scope');
    expect(store.hasModelTrialCapability()).toBe(false);
    await expect(store.runPreparedModelTrialOnce(preparedTrial.id)).rejects.toThrow('model-trial-capability-unavailable');
    expect(prepareCalls).toBe(0);
    expect(streamCalls).toBe(0);
  });

  it('rejects a persisted legacy empty-stop request before authorization or SDK calls', async () => {
    const { store } = openStore();
    const preparedTrial = store.prepareModelTrial(input);
    ensureTrialConditionsConfirmed(store, preparedTrial.id);
    const legacyPayload = {
      ...modelTrialRequestPayload(input.providerId, input.modelId),
      config: { ...modelTrialRequestPayload(input.providerId, input.modelId).config, stop: [] },
    };
    const legacyDigest = modelTrialDigest(legacyPayload);
    store.db.prepare('UPDATE workbench_model_trial_preparations SET request_config_json=?,request_payload_json=?,request_digest=? WHERE id=?')
      .run(JSON.stringify(legacyPayload.config), JSON.stringify(legacyPayload), legacyDigest, preparedTrial.id);
    let prepareCalls = 0;
    let streamCalls = 0;
    const retryPolicy = { maxRetries: 0 };
    const llm = {
      listProviders: () => [{ id: input.providerId, name: 'Synthetic DSH provider' }],
      providerRetryPolicy: () => retryPolicy,
      prepareCall: async (config) => {
        prepareCalls += 1;
        return { config, retryPolicy, stream: async function* () { streamCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } }; } };
      },
    };
    const capability = createDshModelTrialTransport({ store, llm, resolveCostProof: (scope) => syntheticCostProof(scope) });
    store.setModelTrialLlmRuntime(llm, capability);
    expect(store.hasModelTrialCapability()).toBe(false);
    await expect(store.runPreparedModelTrialOnce(preparedTrial.id)).rejects.toThrow('model-trial-capability-unavailable');
    expect(prepareCalls).toBe(0);
    expect(streamCalls).toBe(0);
  });

  it('rejects a self-consistent legacy empty-stop approval before prepareCall', async () => {
    const request = senderRequest();
    const policy = senderPolicy('attempt.synthetic.legacy-stop');
    const currentPayload = modelTrialRequestPayload(input.providerId, input.modelId);
    const legacyPayload = { ...currentPayload, config: { ...currentPayload.config, stop: [] } };
    request.config = legacyPayload.config;
    request.requestDigest = modelTrialDigest(legacyPayload);
    request.configDigest = modelTrialDigest(legacyPayload.config);
    policy.requestDigest = request.requestDigest;
    policy.configDigest = request.configDigest;
    const legacyScope = {
      providerId: request.providerId, modelId: request.modelId, currency: policy.currency,
      supplierName: policy.supplierName, contractContentDigest: policy.retentionPolicyDigest,
      requestDigest: request.requestDigest, configDigest: request.configDigest, retryPolicyDigest: policy.retryPolicyDigest,
      config: legacyPayload.config, messages: legacyPayload.messages, tools: legacyPayload.tools, amountCeiling: policy.amountCeiling,
    };
    const legacyProof = syntheticCostProof(legacyScope, { retryPolicyDigest: policy.retryPolicyDigest });
    const legacyQuote = evaluateModelTrialCostProof(legacyProof, legacyScope);
    expect(legacyQuote).not.toBeNull();
    policy.costProofId = legacyQuote.policyId;
    policy.costProofVersion = legacyQuote.version;
    policy.costProofDigest = legacyQuote.proofDigest;
    policy.costPolicyValidUntil = legacyQuote.validUntil;
    policy.quotedTotal = legacyQuote.quotedTotal;
    const prepareCall = vi.fn();
    const validateAttempt = vi.fn(() => true);
    const recordTerminalReceipt = vi.fn(() => true);
    const sender = createDshModelTrialSender({ prepareCall }, { validateAttempt, recordTerminalReceipt });

    await expect(sender(request, policy)).rejects.toThrow('dsh-model-trial-request-invalid');
    expect(prepareCall).not.toHaveBeenCalled();
    expect(validateAttempt).not.toHaveBeenCalled();
    expect(recordTerminalReceipt).not.toHaveBeenCalled();
  });

  it('invalidates the frozen policy during prepare and prevents a stream after notification or lifecycle replacement', async () => {
    for (const invalidation of ['event', 'replacement', 'b05-revoked', 'policy-expired', 'budget-changed',
      'supplier-changed', 'retention-changed', 'proof-version-changed', 'resolved-config-changed']) {
      const { store } = openStore();
      const preparedTrial = store.prepareModelTrial(input);
      ensureTrialConditionsConfirmed(store, preparedTrial.id);
      let releasePrepare;
      let prepareCalls = 0;
      let streamCalls = 0;
      let currentTime = Date.now();
      let proofVersion = '1';
      const policyValidUntil = currentTime + 60_000;
      const retryPolicy = { maxRetries: 0 };
      const llm = {
        listProviders: () => [{ id: input.providerId, name: 'Synthetic DSH provider' }],
        providerRetryPolicy: () => retryPolicy,
        prepareCall: vi.fn(() => { prepareCalls += 1; return new Promise((resolve) => { releasePrepare = () => resolve({
          config: invalidation === 'resolved-config-changed'
            ? { ...modelTrialRequestPayload(input.providerId, input.modelId).config, maxTokens: 63 }
            : modelTrialRequestPayload(input.providerId, input.modelId).config,
          retryPolicy,
          stream: async function* () { streamCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } }; },
        }); }); }),
      };
      const capability = createDshModelTrialTransport({ store, llm, now: () => currentTime, resolveCostProof: (scope) => {
        const proof = syntheticCostProof(scope);
        proof.version = proofVersion;
        proof.validUntil = policyValidUntil;
        return proof;
      } });
      store.setModelTrialLlmRuntime(llm, capability);
      const pending = runConfirmedTrial(store, preparedTrial.id);
      await vi.waitFor(() => expect(llm.prepareCall).toHaveBeenCalledOnce());
      if (invalidation === 'event') store.invalidateModelTrialTransport();
      if (invalidation === 'replacement') store.setModelTrialLlmRuntime({ ...llm }, null);
      if (invalidation === 'b05-revoked') store.revokeModelTrialConditionConfirmation({ confirmationId: store.listModelTrialConditionConfirmations()[0].id });
      if (invalidation === 'policy-expired') currentTime = policyValidUntil + 1;
      if (invalidation === 'budget-changed') store.db.prepare('UPDATE workbench_model_trial_preparations SET amount_ceiling=? WHERE id=?').run('0.24', preparedTrial.id);
      if (invalidation === 'supplier-changed') store.db.prepare('UPDATE workbench_long_term_model_contract_draft SET supplier_name=? WHERE singleton=1').run('Changed supplier');
      if (invalidation === 'retention-changed') store.db.prepare('UPDATE workbench_long_term_model_contract_draft SET retention_policy=? WHERE singleton=1').run('Changed retention');
      if (invalidation === 'proof-version-changed') proofVersion = '2';
      if (!['resolved-config-changed', 'proof-version-changed'].includes(invalidation)) expect(capability.isAvailable(), invalidation).toBe(false);
      releasePrepare();
      await expect(pending).resolves.toMatchObject({ status: 'outcome_unknown' });
      expect(prepareCalls).toBe(1);
      expect(streamCalls, invalidation).toBe(0);
    }
  });

  it('uses exact micro-dollar ceiling comparison without rounding an approved cap upward', () => {
    const scope = {
      providerId: input.providerId, modelId: input.modelId, currency: 'USD', amountCeiling: '0.250000',
      supplierName: 'Synthetic test supplier', contractContentDigest: 'e'.repeat(64),
      requestDigest: 'b'.repeat(64), configDigest: 'c'.repeat(64), retryPolicyDigest: modelTrialDigest({ maxRetries: 0 }),
      config: { maxTokens: 64 }, messages: [{ content: [{ type: 'text', text: MODEL_TRIAL_PROMPT }] }], tools: [],
    };
    const proof = syntheticCostProof(scope);
    expect(evaluateModelTrialCostProof(proof, scope)).not.toBeNull();
    expect(evaluateModelTrialCostProof(proof, { ...scope, amountCeiling: '0.001' })).not.toBeNull();
    const oneCent = { ...proof, charges: proof.charges.map((charge) => charge.category === 'request_fee'
      ? { ...charge, rateNumeratorMinor: '1', rateDenominator: '1000' } : charge) };
    expect(evaluateModelTrialCostProof(oneCent, { ...scope, amountCeiling: '0.01' })).not.toBeNull();
    expect(evaluateModelTrialCostProof(oneCent, { ...scope, amountCeiling: '0.009' })).toBeNull();
  });

  it('keeps prepared-route mismatches and non-success terminals unknown without retry', async () => {
    const request = senderRequest();
    const policy = senderPolicy('attempt.synthetic.unknown');
    const wrongRoute = { prepareCall: vi.fn(async () => ({ config: { ...request.config, provider: 'other.provider' }, retryPolicy: { maxRetries: 0 }, stream: vi.fn() })) };
    await expect(createTestModelTrialSender(wrongRoute, { validateAttempt: () => true })(request, policy)).rejects.toThrow('dsh-model-trial-prepared-route-mismatch');
    expect(wrongRoute.prepareCall).toHaveBeenCalledOnce();
    const stream = vi.fn(async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SYNTHETIC' } } }; });
    const llm = { prepareCall: vi.fn(async (config) => ({ config, retryPolicy: { maxRetries: 0 }, stream })) };
    await expect(createTestModelTrialSender(llm, { validateAttempt: () => true })(request, policy)).rejects.toThrow('dsh-model-trial-terminal-outcome-unknown');
    expect(llm.prepareCall).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledOnce();
  });

  it('rejects changed authorization, malformed inputs, expiry, missing terminals, and sender reentry before a second dispatch', async () => {
    const request = senderRequest();
    const policy = senderPolicy('attempt.synthetic.recheck');
    const stream = vi.fn(async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; });
    const llm = { prepareCall: vi.fn(async (config) => ({ config, retryPolicy: { maxRetries: 0 }, stream })) };
    const checks = vi.fn(() => checks.mock.calls.length === 1);
    await expect(createTestModelTrialSender(llm, { validateAttempt: checks })(request, policy)).rejects.toThrow('dsh-model-trial-authorization-no-longer-current');
    expect(checks).toHaveBeenCalledTimes(2);
    expect(llm.prepareCall).toHaveBeenCalledOnce();
    expect(stream).not.toHaveBeenCalled();

    const expired = { ...policy, attemptId: 'attempt.synthetic.expired', quoteExpiresAt: Date.now() - 1 };
    const expiredLlm = { prepareCall: vi.fn() };
    await expect(createTestModelTrialSender(expiredLlm, { validateAttempt: () => true })(request, expired)).rejects.toThrow('dsh-model-trial-request-invalid');
    expect(expiredLlm.prepareCall).not.toHaveBeenCalled();

    const accessorRequest = { ...request, get prompt() { throw new Error('getter must not run'); } };
    const accessorLlm = { prepareCall: vi.fn() };
    await expect(createTestModelTrialSender(accessorLlm, { validateAttempt: () => true })(accessorRequest, policy)).rejects.toThrow('dsh-model-trial-request-invalid');
    expect(accessorLlm.prepareCall).not.toHaveBeenCalled();

    for (const [label, changed] of [
      ['changed text', { ...request, messages: [{ role: 'user', content: [{ type: 'text', text: 'unapproved body' }] }] }],
      ['extra tools', { ...request, tools: [{ name: 'unapproved-tool' }] }],
      ['second message', { ...request, messages: [...request.messages, { role: 'user', content: [{ type: 'text', text: 'second message' }] }] }],
    ]) {
      const changedLlm = { prepareCall: vi.fn() };
      await expect(createTestModelTrialSender(changedLlm, { validateAttempt: () => true })(changed, { ...policy, attemptId: `attempt.synthetic.${label.replaceAll(' ', '-')}` }))
        .rejects.toThrow('dsh-model-trial-request-invalid');
      expect(changedLlm.prepareCall).not.toHaveBeenCalled();
    }

    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const expiringPolicy = { ...policy, attemptId: 'attempt.synthetic.expires-during-prepare', approvalExpiresAt: 2_000, quoteExpiresAt: 2_000 };
    const neverStream = vi.fn(async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; });
    const expiringLlm = { prepareCall: vi.fn(async (config) => { now = 3_000; return { config, retryPolicy: { maxRetries: 0 }, stream: neverStream }; }) };
    await expect(createTestModelTrialSender(expiringLlm, { validateAttempt: () => true })(request, expiringPolicy)).rejects.toThrow('dsh-model-trial-authorization-expired');
    expect(expiringLlm.prepareCall).toHaveBeenCalledOnce();
    expect(neverStream).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    for (const [terminalCase, chunks] of [
      ['missing', []],
      ['repeated', [{ type: 'finish', reason: { kind: 'stop' } }, { type: 'finish', reason: { kind: 'stop' } }]],
      ['after-finish', [{ type: 'finish', reason: { kind: 'stop' } }, { type: 'text-delta', text: 'late' }]],
      ['aborted', [{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED' } } }]],
      ['stream-throw', null],
    ]) {
      const modelStream = vi.fn(async function* () {
        if (terminalCase === 'stream-throw') throw new Error('synthetic stream failure');
        for (const chunk of chunks) yield chunk;
      });
      const modelLlm = { prepareCall: vi.fn(async (config) => ({ config, retryPolicy: { maxRetries: 0 }, stream: modelStream })) };
      const uniquePolicy = { ...policy, attemptId: `attempt.synthetic.${terminalCase}` };
      await expect(createTestModelTrialSender(modelLlm, { validateAttempt: () => true })(request, uniquePolicy)).rejects.toThrow('dsh-model-trial-terminal-outcome-unknown');
      expect(modelLlm.prepareCall).toHaveBeenCalledOnce();
      expect(modelStream).toHaveBeenCalledOnce();
    }
    const prepareFailure = { prepareCall: vi.fn(async () => { throw new Error('synthetic prepare failure'); }) };
    await expect(createTestModelTrialSender(prepareFailure, { validateAttempt: () => true })(request, { ...policy, attemptId: 'attempt.synthetic.prepare-throw' })).rejects.toThrow('synthetic prepare failure');
    expect(prepareFailure.prepareCall).toHaveBeenCalledOnce();
  });

  it('rejects a concurrent repeat attempt before a second prepareCall', async () => {
    const request = senderRequest();
    const policy = senderPolicy('attempt.synthetic.concurrent');
    let releasePrepare;
    const stream = vi.fn(async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; });
    const llm = { prepareCall: vi.fn(() => new Promise((resolve) => { releasePrepare = () => resolve({ config: request.config, retryPolicy: { maxRetries: 0 }, stream }); })) };
    const sender = createTestModelTrialSender(llm, { validateAttempt: () => true });
    const first = sender(request, policy);
    await Promise.resolve();
    await expect(sender(request, policy)).rejects.toThrow('dsh-model-trial-attempt-already-consumed');
    expect(llm.prepareCall).toHaveBeenCalledOnce();
    releasePrepare();
    await expect(first).resolves.toMatchObject({ accepted: true, attemptId: policy.attemptId });
    expect(stream).toHaveBeenCalledOnce();
  });

  it('persists an identity-bound local terminal receipt and reconciles it after reopening without sending', async () => {
    const { store, stateDir } = openStore();
    const preparedTrial = store.prepareModelTrial(input);
    const confirmation = ensureTrialConditionsConfirmed(store, preparedTrial.id);
    let prepareCalls = 0;
    let streamCalls = 0;
    const retryPolicy = { maxRetries: 0 };
    const llm = { prepareCall: async (config) => {
      prepareCalls += 1;
      return { config, retryPolicy, stream: async function* () {
        streamCalls += 1;
        store.revokeModelTrialConditionConfirmation({ confirmationId: confirmation.id });
        yield { type: 'finish', reason: { kind: 'stop' } };
      } };
    } };
    const cap = modelTrialCapability({ approval: { retryPolicyDigest: modelTrialDigest(retryPolicy) }, send: (request, policy) => createDshModelTrialSender(llm, {
      validateAttempt: (currentRequest, currentPolicy) => store.validateModelTrialSenderAttempt(currentRequest, currentPolicy),
      recordTerminalReceipt: (currentRequest, currentPolicy, terminalKind) => store.recordModelTrialTerminalReceipt(currentRequest, currentPolicy, terminalKind),
    })(request, policy) });
    store.modelTrialCapability = cap.capability;
    await expect(runConfirmedTrial(store, preparedTrial.id)).resolves.toMatchObject({ status: 'transport_accepted' });
    const receipt = store.getModelTrialTerminalReceipt(preparedTrial.id);
    expect(receipt).toMatchObject({ preparationId: preparedTrial.id, providerId: input.providerId, modelId: input.modelId, terminalKind: 'stop' });
    expect(receipt.evidenceId).toMatch(/^local-model-trial:/);
    expect(receipt).not.toHaveProperty('body');
    expect(receipt).not.toHaveProperty('usage');
    expect(receipt).not.toHaveProperty('credential');
    expect(prepareCalls).toBe(1);
    expect(streamCalls).toBe(1);

    store.db.prepare("UPDATE workbench_model_trial_attempts SET status='outcome_unknown',sender_pid=2147483647 WHERE preparation_id=?").run(preparedTrial.id);
    closeStore(store);
    const reopened = openStore(stateDir);
    const owner = ownerService(reopened.store);
    const tamperCases = [
      ['quote_id', 'tampered.quote'], ['provider_id', 'tampered.provider'], ['evidence_id', 'local-model-trial:tampered'],
      ['recorded_at', 'tampered.timestamp'],
    ];
    for (const [column, value] of tamperCases) {
      reopened.store.db.prepare(`UPDATE workbench_model_trial_terminal_receipts SET ${column}=? WHERE attempt_id=?`).run(value, receipt.attemptId);
      expect(reopened.store.getModelTrialTerminalReceipt(preparedTrial.id)).toBeNull();
      await expect(owner.reconcileModelTrialAttempt({ preparationId: preparedTrial.id })).rejects.toThrow('model-trial-reconciliation-unavailable');
      expect(reopened.store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE id=?').get(receipt.attemptId).status).toBe('outcome_unknown');
      expect(reopened.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_reconciliation_audit WHERE attempt_id=?').get(receipt.attemptId).count).toBe(0);
      const original = {
        quote_id: receipt.quoteId, provider_id: receipt.providerId, evidence_id: receipt.evidenceId, recorded_at: receipt.recordedAt,
      }[column];
      reopened.store.db.prepare(`UPDATE workbench_model_trial_terminal_receipts SET ${column}=? WHERE attempt_id=?`).run(original, receipt.attemptId);
    }
    const workspace = await owner.getWorkspace();
    expect(workspace.modelTrialRunAvailable).toBe(false);
    expect(workspace.modelTrialReconcileAvailable).toBe(true);
    await expect(owner.reconcileModelTrialAttempt({ preparationId: preparedTrial.id })).resolves.toEqual({ preparationId: preparedTrial.id, status: 'transport_accepted' });
    expect(reopened.store.getModelTrialTerminalReceipt(preparedTrial.id)).toEqual(receipt);
    expect(reopened.store.db.prepare('SELECT evidence_id FROM workbench_model_trial_reconciliation_audit WHERE attempt_id=?').get(receipt.attemptId)).toEqual({ evidence_id: receipt.evidenceId });
    expect(prepareCalls).toBe(1);
    expect(streamCalls).toBe(1);
    reopened.store.db.prepare('UPDATE workbench_model_trial_terminal_receipts SET binding_digest=? WHERE attempt_id=?').run('0'.repeat(64), receipt.attemptId);
    expect(reopened.store.getModelTrialTerminalReceipt(preparedTrial.id)).toBeNull();
    closeStore(reopened.store);
  });

  it('fails closed when local receipt storage fails and rechecks revoked conditions after prepareCall', async () => {
    const failed = openStore();
    const failedPreparation = failed.store.prepareModelTrial(input);
    ensureTrialConditionsConfirmed(failed.store, failedPreparation.id);
    failed.store.db.exec("CREATE TRIGGER deny_model_trial_terminal_receipt BEFORE INSERT ON workbench_model_trial_terminal_receipts BEGIN SELECT RAISE(ABORT, 'synthetic receipt write failure'); END");
    let failedPrepareCalls = 0;
    const retryPolicy = { maxRetries: 0 };
    const failedLlm = { prepareCall: async (config) => ({ config, retryPolicy, stream: async function* () { failedPrepareCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } }; } }) };
    const failedCap = modelTrialCapability({ approval: { retryPolicyDigest: modelTrialDigest(retryPolicy) }, send: (request, policy) => createDshModelTrialSender(failedLlm, {
      validateAttempt: (currentRequest, currentPolicy) => failed.store.validateModelTrialSenderAttempt(currentRequest, currentPolicy),
      recordTerminalReceipt: (currentRequest, currentPolicy, terminalKind) => failed.store.recordModelTrialTerminalReceipt(currentRequest, currentPolicy, terminalKind),
    })(request, policy) });
    failed.store.modelTrialCapability = failedCap.capability;
    await expect(runConfirmedTrial(failed.store, failedPreparation.id)).resolves.toMatchObject({ status: 'outcome_unknown' });
    expect(failedPrepareCalls).toBe(1);
    expect(failed.store.getModelTrialTerminalReceipt(failedPreparation.id)).toBeNull();
    await expect(runConfirmedTrial(failed.store, failedPreparation.id)).rejects.toThrow('model-trial-already-consumed');
    expect(failedPrepareCalls).toBe(1);

    const revoked = openStore();
    const revokedPreparation = revoked.store.prepareModelTrial(input);
    const confirmation = ensureTrialConditionsConfirmed(revoked.store, revokedPreparation.id);
    let streamCalls = 0;
    const revokedLlm = { prepareCall: async (config) => {
      revoked.store.revokeModelTrialConditionConfirmation({ confirmationId: confirmation.id });
      return { config, retryPolicy, stream: async function* () { streamCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } }; } };
    } };
    const revokedCap = modelTrialCapability({ approval: { retryPolicyDigest: modelTrialDigest(retryPolicy) }, send: (request, policy) => createDshModelTrialSender(revokedLlm, {
      validateAttempt: (currentRequest, currentPolicy) => revoked.store.validateModelTrialSenderAttempt(currentRequest, currentPolicy),
      recordTerminalReceipt: (currentRequest, currentPolicy, terminalKind) => revoked.store.recordModelTrialTerminalReceipt(currentRequest, currentPolicy, terminalKind),
    })(request, policy) });
    revoked.store.modelTrialCapability = revokedCap.capability;
    await expect(runConfirmedTrial(revoked.store, revokedPreparation.id)).resolves.toMatchObject({ status: 'outcome_unknown' });
    expect(streamCalls).toBe(0);
    expect(revoked.store.getModelTrialTerminalReceipt(revokedPreparation.id)).toBeNull();
  });

  it('registers strict Owner condition codecs and maps both actions through the DSH client adapter', () => {
    const remote = fs.readFileSync(new URL('../src/client/remote.mjs', import.meta.url), 'utf8');
    const adapter = fs.readFileSync(new URL('../src/client/dsh-client.mjs', import.meta.url), 'utf8');
    expect(remote).toContain("['confirmModelTrialConditions', [{ name: 'input', source: 'json'");
    expect(remote).toContain("strictCodec: objectArg('ModelTrialConditionConfirmationInput', modelTrialConditionConfirmationInput)");
    expect(remote).toContain("['revokeModelTrialConditionConfirmation', [{ name: 'input', source: 'json'");
    expect(remote).toContain("strictCodec: objectArg('ModelTrialConditionRevocationInput', modelTrialConditionRevocationInput)");
    expect(adapter).toContain("confirmModelTrialConditions: (input) => callPage('confirmModelTrialConditions', input)");
    expect(adapter).toContain("revokeModelTrialConditionConfirmation: (input) => callPage('revokeModelTrialConditionConfirmation', input)");
  });

  it('requires Owner confirmation for the current service digest and records it on the one-time attempt', async () => {
    const { store } = openStore();
    const prepared = store.prepareModelTrial(input);
    materializeTestModelTrialControls(store, prepared.id);
    const draft = store.saveLongTermModelContractDraft({
      supplierName: 'Synthetic supplier', providerId: input.providerId,
      chargePolicy: 'Test condition only; not a trusted quote', retentionPolicy: 'Synthetic payload only',
    });
    const owner = ownerService(store);
    const guest = ownerService(store, 'user');
    await expect(guest.confirmModelTrialConditions({ preparationId: prepared.id, expectedContractContentDigest: draft.contentDigest })).rejects.toThrow('owner-required');
    await expect(owner.confirmModelTrialConditions({ preparationId: prepared.id, expectedContractContentDigest: '0'.repeat(64) })).rejects.toThrow('model-trial-condition-digest-mismatch');
    expect(store.listModelTrialConditionConfirmations()).toEqual([]);
    const conditionInput = modelTrialConditionConfirmationInput();
    expect(conditionInput.parse({ preparationId: prepared.id, expectedContractContentDigest: draft.contentDigest })).toEqual({ preparationId: prepared.id, expectedContractContentDigest: draft.contentDigest });
    expect(() => conditionInput.parse({ preparationId: prepared.id, expectedContractContentDigest: draft.contentDigest, providerId: input.providerId })).toThrow();
    const confirmation = await owner.confirmModelTrialConditions({ preparationId: prepared.id, expectedContractContentDigest: draft.contentDigest });
    expect(confirmation).toMatchObject({ preparationId: prepared.id, providerId: input.providerId, contractContentDigest: draft.contentDigest, revokedAt: null });
    expect((await owner.getWorkspace()).modelTrialConditionConfirmations).toContainEqual(confirmation);

    const capability = modelTrialCapability();
    store.modelTrialCapability = capability.capability;
    await expect(owner.runPreparedModelTrialOnce({ preparationId: prepared.id })).resolves.toMatchObject({ status: 'transport_accepted' });
    expect(capability.calls).toHaveLength(1);
    expect(store.listModelTrialAttempts()[0]).toMatchObject({
      preparationId: prepared.id, conditionConfirmationId: confirmation.id, contractContentDigest: draft.contentDigest,
    });
  });

  it('invalidates prior condition confirmations on draft change, including change-back, and permits a fresh confirmation only', async () => {
    const { store } = openStore();
    const prepared = store.prepareModelTrial(input);
    materializeTestModelTrialControls(store, prepared.id);
    const firstDraft = store.saveLongTermModelContractDraft({ supplierName: 'Synthetic supplier', providerId: input.providerId, chargePolicy: 'A', retentionPolicy: 'R' });
    const first = store.confirmModelTrialConditions({ preparationId: prepared.id, expectedContractContentDigest: firstDraft.contentDigest });
    store.saveLongTermModelContractDraft({ supplierName: 'Synthetic supplier', providerId: input.providerId, chargePolicy: 'A', retentionPolicy: 'R', expectedContentDigest: firstDraft.contentDigest });
    expect(store.listModelTrialConditionConfirmations().find(({ id }) => id === first.id)?.revokedAt).toBeNull();
    store.saveLongTermModelContractDraft({ supplierName: 'Synthetic supplier', providerId: input.providerId, chargePolicy: 'B', retentionPolicy: 'R', expectedContentDigest: firstDraft.contentDigest });
    const returnedDraft = store.saveLongTermModelContractDraft({ supplierName: 'Synthetic supplier', providerId: input.providerId, chargePolicy: 'A', retentionPolicy: 'R' });
    expect(returnedDraft.contentDigest).toBe(firstDraft.contentDigest);
    expect(store.listModelTrialConditionConfirmations().find(({ id }) => id === first.id)?.revokedAt).toBeTruthy();
    const capability = modelTrialCapability();
    store.modelTrialCapability = capability.capability;
    await expect(store.runPreparedModelTrialOnce(prepared.id)).rejects.toThrow('model-trial-condition-confirmation-required');
    expect(capability.calls).toEqual([]);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_attempts').get().count).toBe(0);
    const fresh = store.confirmModelTrialConditions({ preparationId: prepared.id, expectedContractContentDigest: returnedDraft.contentDigest });
    expect(fresh.id).not.toBe(first.id);
    const owner = ownerService(store);
    const revokeInput = modelTrialConditionRevocationInput();
    expect(revokeInput.parse({ confirmationId: fresh.id })).toEqual({ confirmationId: fresh.id });
    await owner.revokeModelTrialConditionConfirmation({ confirmationId: fresh.id });
    const revokedCapability = modelTrialCapability();
    store.modelTrialCapability = revokedCapability.capability;
    await expect(store.runPreparedModelTrialOnce(prepared.id)).rejects.toThrow('model-trial-condition-confirmation-required');
    expect(revokedCapability.calls).toEqual([]);
    const finalConfirmation = await owner.confirmModelTrialConditions({ preparationId: prepared.id, expectedContractContentDigest: returnedDraft.contentDigest });
    expect(finalConfirmation.id).not.toBe(fresh.id);
    await expect(store.runPreparedModelTrialOnce(prepared.id)).resolves.toMatchObject({ status: 'transport_accepted' });
    expect(revokedCapability.calls).toHaveLength(1);
  });

  it('cleans the exact unsent attempt when its condition confirmation is revoked before send', async () => {
    const { store } = openStore();
    const prepared = store.prepareModelTrial(input);
    materializeTestModelTrialControls(store, prepared.id);
    const draft = store.saveLongTermModelContractDraft({ supplierName: 'Synthetic supplier', providerId: input.providerId, chargePolicy: 'Test only', retentionPolicy: 'Synthetic only' });
    const confirmation = store.confirmModelTrialConditions({ preparationId: prepared.id, expectedContractContentDigest: draft.contentDigest });
    let sends = 0;
    store.modelTrialCapability = modelTrialCapability({ send: async () => { sends += 1; return null; } }).capability;
    const transaction = store.transaction.bind(store);
    let first = true;
    store.transaction = (fn) => {
      const result = transaction(fn);
      if (first) {
        first = false;
        store.db.prepare('UPDATE workbench_model_trial_condition_confirmations SET revoked_at=? WHERE id=?').run(new Date().toISOString(), confirmation.id);
      }
      return result;
    };
    await expect(store.runPreparedModelTrialOnce(prepared.id)).rejects.toThrow('model-trial-condition-changed-before-send');
    expect(sends).toBe(0);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_attempts').get().count).toBe(0);
  });

  it('shows the exact condition and preparation consent separately from send capability', () => {
    const draft = {
      supplierName: 'Synthetic supplier', providerId: input.providerId, chargePolicy: 'Quoted terms are unverified', retentionPolicy: 'Synthetic data only',
      contentDigest: 'a'.repeat(64), verificationStatus: 'pending_verification', approvalStatus: 'pending_approval',
    };
    const markup = renderToStaticMarkup(React.createElement(LongTermServiceContractPanel, {
      draft, preparations: [{ id: 'preparation.synthetic', providerId: input.providerId, modelId: input.modelId, currency: 'USD', amountCeiling: '0.25', promptId: MODEL_TRIAL_PROMPT_ID, requestCount: 1, status: 'preflight_blocked', requestSent: false }],
      attempts: [], confirmations: [{ id: 'confirmation.synthetic', preparationId: 'preparation.synthetic', contractContentDigest: draft.contentDigest, revokedAt: null }], onConfirmPreparation: vi.fn(), onRevokeConfirmation: vi.fn(),
    }));
    expect(markup).toContain('已有匹配的有效确认');
    expect(markup).toContain('撤回本次确认');
    expect(markup).toContain('不会核实报价、限制实际费用或批准模型调用');
    expect(markup).toContain('撤回也不能取消已发送请求');
    expect(markup).toContain('Synthetic supplier');
    const trialMarkup = renderToStaticMarkup(React.createElement(ModelTrialPanel, { records: [], modelTrialRunAvailable: false }));
    expect(trialMarkup).not.toContain('手动单次试跑（Host 独立核验）');
  });

  it('exposes condition consent in the ordinary collapsed todo area without enabling a trial', () => {
    const draft = {
      supplierName: 'Synthetic supplier', providerId: input.providerId, chargePolicy: 'Unverified synthetic terms', retentionPolicy: 'Synthetic inputs only',
      contentDigest: 'b'.repeat(64), verificationStatus: 'pending_verification', approvalStatus: 'pending_approval',
    };
    const markup = renderToStaticMarkup(React.createElement(TodoPage, {
      handoffs: [], cards: [], busy: false, executionStatus: value => value, formatDate: () => '', onViewHandoff() {},
      modelTrialProps: { records: [], draft: {}, onDraftChange() {}, onPrepare: async () => null, preview: true, modelTrialRunAvailable: true },
      longTermContractProps: { draft, preparations: [{ id: 'preparation.synthetic', providerId: input.providerId, modelId: input.modelId, currency: 'USD', amountCeiling: '0.25', promptId: MODEL_TRIAL_PROMPT_ID, requestCount: 1, status: 'preflight_blocked', requestSent: false }], attempts: [], confirmations: [], onConfirmPreparation: vi.fn(), onRevokeConfirmation: vi.fn() },
    }));
    expect(markup).toContain('<details class="todo-handoff-fold todo-model-trial-fold">');
    expect(markup).toContain('<summary>模型服务安全测试</summary>');
    expect(markup).toContain('确认测试请求条件');
    expect(markup).toContain('预览只暂存测试条件，刷新后清除；不会连接模型服务或发送请求。');
    expect(markup).not.toContain('记录条件 / 准备模型控件');
    expect(markup).not.toContain('当前 Host 报告了独立单次调用能力');
    expect(markup).toContain('保存条件并检查模型');
    expect(markup).not.toContain('手动单次试跑（Host 独立核验）');
    expect(markup).not.toContain(' open=""');
  });

  it('keeps provider and model input patterns valid under HTML v-mode without widening the shared contract', () => {
    const markup = renderToStaticMarkup(React.createElement(ModelTrialPanel, { records: [] }));
    const patterns = [...markup.matchAll(/pattern="([^"]+)"/gu)].map((match) => match[1]);
    const providerPattern = new RegExp(`^(?:${patterns[0]})$`, 'v');
    const modelPattern = new RegExp(`^(?:${patterns[1]})$`, 'v');
    const accepted = {
      ...input,
      providerId: 'vendor/fast-adapter',
      modelId: 'model:alpha+beta/fast-tier',
    };

    expect(providerPattern.test(accepted.providerId)).toBe(true);
    expect(modelPattern.test(accepted.modelId)).toBe(true);
    expect(() => prepareModelTrial(accepted)).not.toThrow();
    expect(providerPattern.test('bad?provider')).toBe(false);
    expect(modelPattern.test('model?name')).toBe(false);
    expect(markup).toContain('计费依据尚未核实');
    expect(markup).toContain('金额为 0 也不代表免费');
    expect(markup).toContain('系统目前无法据此限制实际费用');
    expect(() => prepareModelTrial({ ...accepted, providerId: 'bad?provider' })).toThrow('invalid-model-trial-provider-id');
    expect(() => prepareModelTrial({ ...accepted, modelId: 'model?name' })).toThrow('invalid-model-trial-model-id');
  });

  it('refuses without a trusted capability and rejects invalid quote or policy before transport', async () => {
    const absent = openStore();
    const prepared = absent.store.prepareModelTrial(input);
    await expect(absent.store.runPreparedModelTrialOnce(prepared.id)).rejects.toThrow('model-trial-capability-unavailable');
    expect(absent.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_attempts').get().count).toBe(0);

    for (const approval of [{ quotedTotal: '0.250001' }, { paidFallback: true }, { quoteTrusted: false }, { routeAssurance: 'other-route' }]) {
      const { store } = openStore(undefined, { modelTrialCapability: {} });
      const preparedTrial = store.prepareModelTrial(input);
      ensureTrialConditionsConfirmed(store, preparedTrial.id);
      const testCap = modelTrialCapability({ approval });
      store.modelTrialCapability = testCap.capability;
      await expect(runConfirmedTrial(store, preparedTrial.id)).rejects.toThrow('model-trial-authorization-invalid');
      expect(testCap.calls).toEqual([]);
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_attempts').get().count).toBe(0);
    }
  });

  it('requires integer current approval and quote expiries before reserving or sending', async () => {
    const now = 1_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const cases = [
      { name: 'missing approval expiry', change: (approval) => { delete approval.approvalExpiresAt; }, code: 'model-trial-authorization-invalid' },
      { name: 'missing quote expiry', change: (approval) => { delete approval.quoteExpiresAt; }, code: 'model-trial-authorization-invalid' },
      { name: 'expired approval', change: (approval) => { approval.approvalExpiresAt = now - 1; }, code: 'model-trial-approval-expired' },
      { name: 'expired quote', change: (approval) => { approval.quoteExpiresAt = now - 1; }, code: 'model-trial-approval-expired' },
      { name: 'approval expires now', change: (approval) => { approval.approvalExpiresAt = now; }, code: 'model-trial-approval-expired' },
      { name: 'quote expires now', change: (approval) => { approval.quoteExpiresAt = now; }, code: 'model-trial-approval-expired' },
    ];
    for (const item of cases) {
      const { store } = openStore();
      const prepared = store.prepareModelTrial(input);
      ensureTrialConditionsConfirmed(store, prepared.id);
      const testCap = modelTrialCapability({
        authorize(scope) {
          const base = modelTrialCapability().capability.authorize(scope);
          item.change(base);
          return base;
        },
      });
      store.modelTrialCapability = testCap.capability;
      await expect(runConfirmedTrial(store, prepared.id)).rejects.toThrow(item.code);
      expect(testCap.calls).toEqual([]);
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_attempts').get().count).toBe(0);
    }
  });

  it('rechecks expiry inside reservation after lock wait and before any attempt is inserted', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { store } = openStore();
    const prepared = store.prepareModelTrial(input);
    ensureTrialConditionsConfirmed(store, prepared.id);
    const testCap = modelTrialCapability({ approval: { approvalExpiresAt: 1_001, quoteExpiresAt: 1_001 } });
    store.modelTrialCapability = testCap.capability;
    const transaction = store.transaction.bind(store);
    let first = true;
    store.transaction = (fn) => {
      if (first) { first = false; now = 1_001; }
      return transaction(fn);
    };
    await expect(runConfirmedTrial(store, prepared.id)).rejects.toThrow('model-trial-approval-expired');
    expect(testCap.calls).toEqual([]);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_attempts').get().count).toBe(0);
  });

  it('clears a proven unsent expired reservation and permits a new valid approval', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { store } = openStore();
    const prepared = store.prepareModelTrial(input);
    ensureTrialConditionsConfirmed(store, prepared.id);
    let expiresAt = 1_001;
    let approvalId = 'approval.expired.once';
    const testCap = modelTrialCapability({
      authorize(scope) {
        const base = modelTrialCapability().capability.authorize(scope);
        return { ...base, approvalId, approvalExpiresAt: expiresAt, quoteExpiresAt: expiresAt };
      },
    });
    store.modelTrialCapability = testCap.capability;
    const transaction = store.transaction.bind(store);
    let first = true;
    store.transaction = (fn) => {
      const result = transaction(fn);
      if (first) { first = false; now = 1_001; }
      return result;
    };
    await expect(runConfirmedTrial(store, prepared.id)).rejects.toThrow('model-trial-approval-expired-before-send');
    expect(testCap.calls).toEqual([]);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_attempts').get().count).toBe(0);

    now = 2_000;
    expiresAt = 3_000;
    approvalId = 'approval.fresh.once';
    await expect(runConfirmedTrial(store, prepared.id)).resolves.toMatchObject({ preparationId: prepared.id, status: 'transport_accepted' });
    expect(testCap.calls).toHaveLength(1);
    expect(testCap.policies[0]).toMatchObject({ approvalId: 'approval.fresh.once', approvalExpiresAt: 3_000, quoteExpiresAt: 3_000 });
    expect(store.db.prepare('SELECT approval_id,status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id)).toMatchObject({ approval_id: 'approval.fresh.once', status: 'transport_accepted' });
  });

  it('retains an expired unsent reservation and reports cleanup failure without entering transport', async () => {
    let now = 5_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { store } = openStore();
    const prepared = store.prepareModelTrial(input);
    ensureTrialConditionsConfirmed(store, prepared.id);
    const testCap = modelTrialCapability({ approval: { approvalExpiresAt: 5_001, quoteExpiresAt: 5_001 } });
    store.modelTrialCapability = testCap.capability;
    store.db.exec('CREATE TRIGGER prevent_trial_attempt_delete BEFORE DELETE ON workbench_model_trial_attempts BEGIN SELECT RAISE(ABORT, "synthetic cleanup failure"); END');
    const transaction = store.transaction.bind(store);
    let first = true;
    store.transaction = (fn) => {
      const result = transaction(fn);
      if (first) { first = false; now = 5_001; }
      return result;
    };
    await expect(runConfirmedTrial(store, prepared.id)).rejects.toThrow('model-trial-expired-before-send-cleanup-failed');
    expect(testCap.calls).toEqual([]);
    expect(store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id)).toEqual({ status: 'reserved' });
    const secondApproval = modelTrialCapability();
    store.modelTrialCapability = secondApproval.capability;
    await expect(runConfirmedTrial(store, prepared.id)).rejects.toThrow('model-trial-already-consumed');
    expect(secondApproval.calls).toEqual([]);
  });

  it('absorbs native rejected authorization promises without invoking custom thenables', async () => {
    const rejected = openStore();
    const prepared = rejected.store.prepareModelTrial(input);
    ensureTrialConditionsConfirmed(rejected.store, prepared.id);
    const promiseCap = modelTrialCapability({ authorize: () => Promise.reject(new Error('synthetic async rejection')) });
    rejected.store.modelTrialCapability = promiseCap.capability;
    ensureTrialConditionsConfirmed(rejected.store, prepared.id);
    await expect(rejected.store.runPreparedModelTrialOnce(prepared.id)).rejects.toThrow('model-trial-authorization-must-be-synchronous');
    expect(promiseCap.calls).toEqual([]);

    const custom = openStore();
    const customPrepared = custom.store.prepareModelTrial(input);
    ensureTrialConditionsConfirmed(custom.store, customPrepared.id);
    let thenCalls = 0;
    const customCap = modelTrialCapability({
      authorize(scope) {
        const base = modelTrialCapability().capability.authorize(scope);
        return { ...base, then() { thenCalls += 1; } };
      },
    });
    custom.store.modelTrialCapability = customCap.capability;
    ensureTrialConditionsConfirmed(custom.store, customPrepared.id);
    await expect(custom.store.runPreparedModelTrialOnce(customPrepared.id)).rejects.toThrow('model-trial-authorization-invalid');
    expect(thenCalls).toBe(0);
    expect(customCap.calls).toEqual([]);
  });

  it('rejects a mutated persisted prompt before authorization or transport', async () => {
    const { store } = openStore();
    const prepared = store.prepareModelTrial(input);
    const testCap = modelTrialCapability();
    store.modelTrialCapability = testCap.capability;
    store.db.prepare('UPDATE workbench_model_trial_preparations SET prompt_text=? WHERE id=?').run('altered prompt', prepared.id);
    await expect(runConfirmedTrial(store, prepared.id)).rejects.toThrow('model-trial-preparation-invalid');
    expect(testCap.calls).toEqual([]);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_attempts').get().count).toBe(0);
  });

  it('serializes a different approved trial while another reservation is still reserved', async () => {
    const { store: first, stateDir } = openStore();
    const second = openStore(stateDir).store;
    const firstPrepared = first.prepareModelTrial(input);
    const secondPrepared = second.prepareModelTrial({ ...input, modelId: 'model-v7.3' });
    let deferredReceipt;
    const firstCap = modelTrialCapability({
      approval: { approvalId: 'approval.synthetic.first' },
      send: (_request, policy) => new Promise((resolve) => { deferredReceipt = () => resolve(acceptedReceipt(policy)); }),
    });
    first.modelTrialCapability = firstCap.capability;
    const pending = runConfirmedTrial(first, firstPrepared.id);
    const secondCap = modelTrialCapability({ approval: { approvalId: 'approval.synthetic.second' } });
    second.modelTrialCapability = secondCap.capability;

    try {
      await expect(runConfirmedTrial(second, secondPrepared.id)).rejects.toThrow('model-trial-slot-busy');
      expect(secondCap.calls).toEqual([]);
      expect(second.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_attempts WHERE preparation_id=?').get(secondPrepared.id).count).toBe(0);
      deferredReceipt();
      await expect(pending).resolves.toMatchObject({ preparationId: firstPrepared.id, status: 'transport_accepted' });
      await expect(runConfirmedTrial(second, secondPrepared.id)).resolves.toMatchObject({ preparationId: secondPrepared.id, status: 'transport_accepted' });
      expect(secondCap.calls).toHaveLength(1);
    } finally {
      deferredReceipt();
      await pending;
      closeStore(first);
      closeStore(second);
    }
  });

  it('reserves atomically across store instances and passes only the frozen synthetic request', async () => {
    const { store: first, stateDir } = openStore();
    const prepared = first.prepareModelTrial(input);
    let deferredReceipt;
    const firstCap = modelTrialCapability({ send: (_request, policy) => new Promise((resolve) => { deferredReceipt = () => resolve(acceptedReceipt(policy)); }) });
    first.modelTrialCapability = firstCap.capability;
    const pending = runConfirmedTrial(first, prepared.id);
    expect(firstCap.capturedScope).toMatchObject({
      preparationId: prepared.id, inputSignature: first.db.prepare('SELECT input_signature FROM workbench_model_trial_preparations WHERE id=?').get(prepared.id).input_signature,
      providerId: input.providerId, modelId: input.modelId, currency: input.currency, amountCeiling: '0.25',
      promptId: MODEL_TRIAL_PROMPT_ID, prompt: MODEL_TRIAL_PROMPT, requestCount: 1, routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE,
      requestDigest: prepared.requestDigest, config: prepared.config, tools: [],
    });
    expect(firstCap.calls).toEqual([expect.objectContaining({
      providerId: input.providerId, modelId: input.modelId, routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE,
      promptId: MODEL_TRIAL_PROMPT_ID, prompt: MODEL_TRIAL_PROMPT, requestCount: 1,
      config: prepared.config, tools: [], requestDigest: prepared.requestDigest,
    })]);
    const attemptRow = first.db.prepare('SELECT * FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id);
    expect(attemptRow.sender_pid).toBe(process.pid);
    expect(first.listModelTrialAttempts()[0]).not.toHaveProperty('senderPid');
    expect(firstCap.policies).toHaveLength(1);
    expect(firstCap.policies[0]).toMatchObject({
      attemptId: attemptRow.id, preparationId: prepared.id, approvalId: 'approval.synthetic.once', quoteId: 'quote.synthetic.once',
      inputDigest: createHash('sha256').update(attemptRow.input_signature).digest('hex'), providerId: input.providerId, modelId: input.modelId,
      currency: input.currency, amountCeiling: '0.25', quotedTotal: '0.25', requestCount: 1,
      forceSingleRequest: true, paidFallback: false, routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE,
      requestDigest: prepared.requestDigest, configDigest: modelTrialDigest(prepared.config),
      conditionConfirmationId: firstCap.policies[0].conditionConfirmationId, contractContentDigest: firstCap.policies[0].contractContentDigest,
    });
    expect(firstCap.policies[0].approvalExpiresAt).toBeGreaterThan(Date.now());
    expect(firstCap.policies[0].quoteExpiresAt).toBeGreaterThan(Date.now());
    expect(Object.isFrozen(firstCap.policies[0])).toBe(true);
    expect(firstCap.policies[0]).not.toHaveProperty('inputSignature');

    const second = openStore(stateDir);
    const secondCap = modelTrialCapability();
    second.store.modelTrialCapability = secondCap.capability;
    await expect(second.store.runPreparedModelTrialOnce(prepared.id)).rejects.toThrow('model-trial-already-consumed');
    expect(secondCap.calls).toEqual([]);
    closeStore(first);
    closeStore(second.store);
    deferredReceipt();
    await expect(pending).resolves.toMatchObject({ status: 'outcome_unknown', preparationId: prepared.id });

    const reopened = openStore(stateDir);
    const reopenedCap = modelTrialCapability();
    reopened.store.modelTrialCapability = reopenedCap.capability;
    await expect(reopened.store.runPreparedModelTrialOnce(prepared.id)).rejects.toThrow('model-trial-already-consumed');
    expect(reopenedCap.calls).toEqual([]);
    expect(reopened.store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id).status).toBe('reserved');
  });

  it('records a strict transport acceptance and rejects reuse of its approval ID', async () => {
    const { store } = openStore();
    const first = store.prepareModelTrial(input);
    const acceptedCap = modelTrialCapability({ approval: { approvalId: 'approval.shared.once' } });
    store.modelTrialCapability = acceptedCap.capability;
    await expect(runConfirmedTrial(store, first.id)).resolves.toMatchObject({ status: 'transport_accepted' });
    expect(store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(first.id).status).toBe('transport_accepted');

    const second = store.prepareModelTrial({ ...input, modelId: 'model-v7.3' });
    const duplicateApprovalCap = modelTrialCapability({ approval: { approvalId: 'approval.shared.once' } });
    store.modelTrialCapability = duplicateApprovalCap.capability;
    await expect(runConfirmedTrial(store, second.id)).rejects.toThrow('model-trial-already-consumed');
    expect(duplicateApprovalCap.calls).toEqual([]);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_attempts').get().count).toBe(1);
  });

  it('keeps the attempt consumed when an immediate receipt is bare, mismatched, or not plain data', async () => {
    const invalidReceipts = [
      ['legacy bare acceptance', () => ({ accepted: true })],
      ['wrong attempt', (policy) => ({ ...acceptedReceipt(policy), attemptId: 'attempt.other' })],
      ['wrong quote', (policy) => ({ ...acceptedReceipt(policy), quoteId: 'quote.other' })],
      ['wrong digest', (policy) => ({ ...acceptedReceipt(policy), inputDigest: '0'.repeat(64) })],
      ['extra field', (policy) => ({ ...acceptedReceipt(policy), detail: 'accepted' })],
      ['non-plain record', (policy) => Object.assign(Object.create({ inherited: true }), acceptedReceipt(policy))],
    ];
    for (const [label, makeReceipt] of invalidReceipts) {
      const { store, stateDir } = openStore();
      const prepared = store.prepareModelTrial(input);
      const capability = modelTrialCapability({ send: async (_request, policy) => makeReceipt(policy) });
      store.modelTrialCapability = capability.capability;
      await expect(runConfirmedTrial(store, prepared.id), label).resolves.toMatchObject({ status: 'outcome_unknown' });
      expect(capability.calls).toHaveLength(1);
      expect(store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id).status).toBe('outcome_unknown');
      await expect(runConfirmedTrial(store, prepared.id)).rejects.toThrow('model-trial-already-consumed');
      expect(capability.calls).toHaveLength(1);
      closeStore(store);
      const reopened = openStore(stateDir);
      const retry = modelTrialCapability();
      reopened.store.modelTrialCapability = retry.capability;
      await expect(reopened.store.runPreparedModelTrialOnce(prepared.id)).rejects.toThrow('model-trial-already-consumed');
      expect(retry.calls).toEqual([]);
      expect(reopened.store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id).status).toBe('outcome_unknown');
    }
  });

  it('reconciles an old reserved attempt only from an exact terminal receipt and leaves it consumed', async () => {
    const interrupted = await createInterruptedTrial();
    const oldDb = new DatabaseSync(interrupted.databasePath);
    oldDb.exec('DROP TABLE workbench_model_trial_reconciliation_audit; ALTER TABLE workbench_model_trial_attempts DROP COLUMN sender_pid');
    oldDb.close();
    const reopened = openStore(interrupted.stateDir);
    const record = reopened.store.listModelTrialAttempts().find((item) => item.preparationId === interrupted.prepared.id);
    expect(record).toMatchObject({ status: 'reserved' });
    expect(reopened.store.db.prepare('SELECT sender_pid FROM workbench_model_trial_attempts WHERE preparation_id=?').get(interrupted.prepared.id).sender_pid).toBeNull();
    expect(reopened.store.db.prepare("SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?").get(interrupted.prepared.id).status).toBe('reserved');
    const owner = ownerService(reopened.store);
    const guest = ownerService(reopened.store, 'user');
    expect((await owner.getWorkspace()).modelTrialReconcileAvailable).toBe(false);
    await expect(owner.reconcileModelTrialAttempt({ preparationId: interrupted.prepared.id })).rejects.toThrow('model-trial-reconciliation-unavailable');
    await expect(owner.reconcileModelTrialAttempt({ preparationId: interrupted.prepared.id, evidenceId: 'client-claim' })).rejects.toThrow('invalid-model-trial-reconcile-request');
    await expect(guest.reconcileModelTrialAttempt({ preparationId: interrupted.prepared.id })).rejects.toThrow('owner-required');
    const capability = modelTrialCapability({ approval: { approvalId: 'approval.synthetic.after-reconcile' } });
    const scopes = [];
    capability.capability.reconcile = async (scope) => { scopes.push(scope); return { ...scope, status: 'transport_accepted', evidenceId: 'evidence.reconcile.001' }; };
    reopened.store.modelTrialCapability = capability.capability;
    expect((await owner.getWorkspace()).modelTrialReconcileAvailable).toBe(true);
    expect(reopened.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workbench_model_trial_reconciliation_audit'").get().name).toBe('workbench_model_trial_reconciliation_audit');
    const savedRecord = reopened.store.listModelTrialPreparations().find((item) => item.id === interrupted.prepared.id);
    const reserved = { preparationId: interrupted.prepared.id, status: 'reserved', createdAt: record.createdAt };
    const visible = renderToStaticMarkup(React.createElement(ModelTrialPanel, { records: [savedRecord], attempts: [reserved], modelTrialReconcileAvailable: true }));
    const hidden = renderToStaticMarkup(React.createElement(ModelTrialPanel, { records: [savedRecord], attempts: [reserved], modelTrialReconcileAvailable: true, preview: true }));
    const unavailable = renderToStaticMarkup(React.createElement(ModelTrialPanel, { records: [savedRecord], attempts: [reserved] }));
    expect(visible).toContain('>查询原请求状态</button>');
    expect(hidden).not.toContain('>查询原请求状态</button>');
    expect(unavailable).not.toContain('>查询原请求状态</button>');
    const receipt = await owner.reconcileModelTrialAttempt({ preparationId: interrupted.prepared.id });
    expect(receipt).toEqual({ preparationId: interrupted.prepared.id, status: 'transport_accepted' });
    const inputSignature = reopened.store.db.prepare('SELECT input_signature FROM workbench_model_trial_attempts WHERE preparation_id=?').get(interrupted.prepared.id).input_signature;
    expect(scopes).toHaveLength(1);
    expect(scopes[0]).toEqual({
      attemptId: expect.any(String), preparationId: interrupted.prepared.id, approvalId: 'approval.synthetic.interrupted',
      quoteId: 'quote.synthetic.once', inputDigest: createHash('sha256').update(inputSignature).digest('hex'),
      providerId: input.providerId, modelId: input.modelId,
    });
    expect(scopes[0]).toEqual(Object.fromEntries(
      ['attemptId', 'preparationId', 'approvalId', 'quoteId', 'inputDigest', 'providerId', 'modelId']
        .map((field) => [field, interrupted.transportPolicy[field]]),
    ));
    expect(scopes[0]).not.toHaveProperty('inputSignature');
    expect(scopes[0]).not.toHaveProperty('billingBasis');
    expect(reopened.store.db.prepare('SELECT evidence_id,reconciled_at FROM workbench_model_trial_reconciliation_audit WHERE attempt_id=?').get(scopes[0].attemptId)).toMatchObject({ evidence_id: 'evidence.reconcile.001' });
    expect(reopened.store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(interrupted.prepared.id).status).toBe('transport_accepted');
    await expect(owner.reconcileModelTrialAttempt({ preparationId: interrupted.prepared.id })).rejects.toThrow('model-trial-attempt-already-settled');
    await expect(owner.runPreparedModelTrialOnce({ preparationId: interrupted.prepared.id })).rejects.toThrow('model-trial-already-consumed');
    expect(capability.calls).toEqual([]);
    const next = reopened.store.prepareModelTrial({ ...input, modelId: 'model-v7.3' });
    ensureTrialConditionsConfirmed(reopened.store, next.id);
    await expect(owner.runPreparedModelTrialOnce({ preparationId: next.id })).resolves.toMatchObject({ status: 'transport_accepted' });
    expect(capability.calls).toHaveLength(1);
  });

  it('manually reconciles a persisted unknown attempt only from the exact terminal receipt without sending again', async () => {
    const { store } = openStore();
    const prepared = store.prepareModelTrial(input);
    let sendCount = 0;
    const capability = modelTrialCapability({ send: async () => { sendCount++; throw new Error('synthetic ambiguous transport'); } });
    store.modelTrialCapability = capability.capability;
    await expect(runConfirmedTrial(store, prepared.id)).resolves.toMatchObject({ status: 'outcome_unknown' });
    const unknown = store.listModelTrialAttempts().find((item) => item.preparationId === prepared.id);
    const attemptId = store.db.prepare('SELECT id FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id).id;
    expect(unknown.status).toBe('outcome_unknown');
    const owner = ownerService(store);
    const guest = ownerService(store, 'agent');
    const savedRecord = store.listModelTrialPreparations().find(({ id }) => id === prepared.id);
    const visible = renderToStaticMarkup(React.createElement(ModelTrialPanel, {
      records: [savedRecord], attempts: [unknown], modelTrialReconcileAvailable: true,
    }));
    const hidden = renderToStaticMarkup(React.createElement(ModelTrialPanel, {
      records: [savedRecord], attempts: [unknown], modelTrialReconcileAvailable: true, preview: true,
    }));
    const unavailable = renderToStaticMarkup(React.createElement(ModelTrialPanel, {
      records: [savedRecord], attempts: [unknown],
    }));
    expect(visible).toContain('>查询原请求状态</button>');
    expect(visible).toContain('请求结果暂时无法确认');
    expect(visible).toContain('请勿重试');
    expect(hidden).not.toContain('>查询原请求状态</button>');
    expect(unavailable).not.toContain('>查询原请求状态</button>');
    await expect(guest.reconcileModelTrialAttempt({ preparationId: prepared.id })).rejects.toThrow('owner-required');

    const before = store.db.prepare('SELECT updated_at FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id).updated_at;
    capability.capability.reconcile = async (scope) => ({ ...scope, approvalId: 'approval.mismatch', status: 'transport_accepted', evidenceId: 'evidence.unknown.bad' });
    await expect(owner.reconcileModelTrialAttempt({ preparationId: prepared.id })).resolves.toEqual({ preparationId: prepared.id, status: 'outcome_unknown' });
    expect(store.db.prepare('SELECT status,updated_at FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id)).toEqual({ status: 'outcome_unknown', updated_at: before });
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_reconciliation_audit').get().count).toBe(0);

    capability.capability.reconcile = async (scope) => ({ ...scope, status: 'transport_accepted', evidenceId: 'evidence.unknown.accepted' });
    await expect(owner.reconcileModelTrialAttempt({ preparationId: prepared.id })).resolves.toEqual({ preparationId: prepared.id, status: 'transport_accepted' });
    expect(store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id).status).toBe('transport_accepted');
    expect(store.db.prepare('SELECT evidence_id FROM workbench_model_trial_reconciliation_audit WHERE attempt_id=?').get(attemptId)).toEqual({ evidence_id: 'evidence.unknown.accepted' });
    await expect(owner.runPreparedModelTrialOnce({ preparationId: prepared.id })).rejects.toThrow('model-trial-already-consumed');
    expect(sendCount).toBe(1);
  });

  it('keeps an in-flight or mismatched reconciliation reserved without audit', async () => {
    const { store, stateDir } = openStore();
    const prepared = store.prepareModelTrial(input);
    let releaseSend;
    let reconcileCalls = 0;
    const capability = modelTrialCapability({ send: () => new Promise((resolve) => { releaseSend = resolve; }) });
    capability.capability.reconcile = async (scope) => { reconcileCalls += 1; return { ...scope, status: 'transport_accepted', evidenceId: 'evidence.live.001' }; };
    store.modelTrialCapability = capability.capability;
    const pending = runConfirmedTrial(store, prepared.id);
    const second = openStore(stateDir).store;
    second.modelTrialCapability = capability.capability;
    await expect(second.reconcileModelTrialAttempt(prepared.id)).resolves.toEqual({ preparationId: prepared.id, status: 'reserved' });
    expect(reconcileCalls).toBe(0);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_reconciliation_audit').get().count).toBe(0);
    releaseSend({ accepted: true });
    await pending;
    closeStore(second);
    const interrupted = await createInterruptedTrial();
    const reopened = openStore(interrupted.stateDir);
    const mismatched = modelTrialCapability();
    mismatched.capability.reconcile = async (scope) => ({ ...scope, approvalId: 'approval.other', status: 'transport_accepted', evidenceId: 'evidence.mismatch.001' });
    reopened.store.modelTrialCapability = mismatched.capability;
    await expect(reopened.store.reconcileModelTrialAttempt(interrupted.prepared.id)).resolves.toMatchObject({ status: 'reserved' });
    mismatched.capability.reconcile = async () => { throw new Error('synthetic capability failure'); };
    await expect(reopened.store.reconcileModelTrialAttempt(interrupted.prepared.id)).resolves.toMatchObject({ status: 'reserved' });
    expect(reopened.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_reconciliation_audit').get().count).toBe(0);
    expect(reopened.store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(interrupted.prepared.id).status).toBe('reserved');
  });

  it('does not overwrite a sender result that settles while reconciliation is awaiting evidence', async () => {
    const interrupted = await createInterruptedTrial();
    const reopened = openStore(interrupted.stateDir);
    let finishReconcile;
    const capability = modelTrialCapability();
    capability.capability.reconcile = (scope) => new Promise((resolve) => {
      finishReconcile = () => resolve({ ...scope, status: 'transport_accepted', evidenceId: 'evidence.race.001' });
    });
    reopened.store.modelTrialCapability = capability.capability;
    const owner = ownerService(reopened.store);
    const pending = owner.reconcileModelTrialAttempt({ preparationId: interrupted.prepared.id });
    expect(typeof finishReconcile).toBe('function');
    const senderDb = new DatabaseSync(interrupted.databasePath);
    senderDb.prepare("UPDATE workbench_model_trial_attempts SET status='outcome_unknown' WHERE preparation_id=? AND status='reserved'").run(interrupted.prepared.id);
    senderDb.close();
    finishReconcile();
    await expect(pending).rejects.toThrow('model-trial-attempt-already-settled');
    expect(reopened.store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(interrupted.prepared.id).status).toBe('outcome_unknown');
    expect(reopened.store.db.prepare('SELECT COUNT(*) AS count FROM workbench_model_trial_reconciliation_audit').get().count).toBe(0);
  });
  it('keeps timeout outcome unknown after reopening and leaves the preflight receipt untouched', async () => {
    const { store, stateDir } = openStore();
    const prepared = store.prepareModelTrial(input);
    const failedCap = modelTrialCapability({ send: async () => { throw new Error('synthetic timeout'); } });
    store.modelTrialCapability = failedCap.capability;
    await expect(runConfirmedTrial(store, prepared.id)).resolves.toMatchObject({ status: 'outcome_unknown' });
    expect(store.db.prepare('SELECT status FROM workbench_model_trial_attempts WHERE preparation_id=?').get(prepared.id).status).toBe('outcome_unknown');
    closeStore(store);

    const reopened = openStore(stateDir);
    const retryCap = modelTrialCapability();
    reopened.store.modelTrialCapability = retryCap.capability;
    await expect(reopened.store.runPreparedModelTrialOnce(prepared.id)).rejects.toThrow('model-trial-already-consumed');
    expect(retryCap.calls).toEqual([]);
    expect(reopened.store.listModelTrialPreparations().find(({ id }) => id === prepared.id)).toMatchObject({ status: 'preflight_blocked', requestSent: false });
  });

  it('keeps the preview adapter to blocked records and renders no start or request control', async () => {
    const adapter = createFixtureAdapter();
    const before = await adapter.getWorkspace();
    const saved = await adapter.prepareModelTrial(input);
    const repeated = await adapter.prepareModelTrial({ ...input, amountCeiling: '0.25' });
    const after = await adapter.getWorkspace();
    expect(repeated).toEqual(saved);
    expect(saved).toMatchObject({ status: 'preflight_blocked', requestSent: false, requestCount: 1 });
    expect(after.handoffs).toEqual(before.handoffs);
    expect((await adapter.getWorkspace()).modelTrialPreparations).toEqual([saved]);

    const html = renderToStaticMarkup(React.createElement(ModelTrialPanel, {
      records: [saved], draft: input, busy: false, onDraftChange() {}, onPrepare: async () => saved,
    }));
    expect(html).toContain('金额为 0 也不代表免费');
    expect(html).toContain(MODEL_TRIAL_PROMPT);
    expect(html).toContain('上次检查：暂不可用，尚未发送请求');
    expect(html).toContain('请勿填写 API Key 或其他提示词');
    expect(html).not.toContain('手动单次试跑');
    expect(html).not.toMatch(/type="submit"[^>]*>\s*(?:启动|调用|试跑)/u);

    const availableHtml = renderToStaticMarkup(React.createElement(ModelTrialPanel, {
      records: [saved], draft: input, busy: false, onDraftChange() {}, onPrepare: async () => saved,
      modelTrialRunAvailable: true, attempts: [],
    }));
    expect(availableHtml).toContain('发送一次测试请求（需单独批准）');
    expect(availableHtml).toContain('本条仍需单独授权');

    const blockedHtml = renderToStaticMarkup(React.createElement(ModelTrialPanel, {
      records: [saved], transportDiagnostics: [{ preparationId: saved.id, routeStatus: 'registered', sendAvailable: false }],
    }));
    expect(blockedHtml).toContain('已找到模型服务配置');
    expect(blockedHtml).toContain('缺少适用的计费规则');
    expect(blockedHtml).toContain('目前无法核实服务商实际账单');

    const previewWithCapability = renderToStaticMarkup(React.createElement(ModelTrialPanel, {
      records: [saved], draft: input, preview: true, busy: false, onDraftChange() {}, onPrepare: async () => saved,
      modelTrialRunAvailable: true, attempts: [],
    }));
    expect(previewWithCapability).not.toContain('手动单次试跑');

    for (const [status, expected] of [
      ['reserved', '已占用本次请求额度，结果待确认'],
      ['outcome_unknown', '结果暂时无法确认'],
      ['transport_accepted', '发送服务已接收请求，服务商结果待确认'],
    ]) {
      const receiptHtml = renderToStaticMarkup(React.createElement(ModelTrialPanel, {
        records: [saved], attempts: [{ preparationId: saved.id, status, createdAt: '2026-11-06T00:00:00.000Z' }],
        draft: input, busy: false, onDraftChange() {}, onPrepare: async () => saved, modelTrialRunAvailable: true,
      }));
      expect(receiptHtml).toContain(expected);
      expect(receiptHtml).toContain('请勿重试');
      expect(receiptHtml).not.toContain('>发送一次测试请求（需单独批准）</button>');
    }
  });
});
