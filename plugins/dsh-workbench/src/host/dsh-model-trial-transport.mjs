import { randomUUID } from 'node:crypto';
import { createDshModelTrialSender } from './dsh-model-trial-sender.mjs';
import { evaluateModelTrialCostProof, modelTrialDigest, resolveTrustedModelTrialCostProof } from './dsh-model-trial-cost-proof.mjs';
import { MODEL_TRIAL_ROUTE_ASSURANCE, modelTrialRequestPayload, modelTrialSignature } from '../shared/model-trial.mjs';

function providersOf(llm) {
  try {
    const value = llm.listProviders();
    if (!Array.isArray(value) || typeof value.then === 'function'
      || value.some((item) => !item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string')) return null;
    return value;
  } catch { return null; }
}

function retryPolicyOf(llm, providerId) {
  try {
    const value = llm.providerRetryPolicy(providerId);
    if (!value || typeof value !== 'object' || typeof value.then === 'function') return null;
    return value;
  } catch { return null; }
}

export function createDshModelTrialTransport({ store, llm, resolveCostProof = resolveTrustedModelTrialCostProof, now = Date.now } = {}) {
  if (!store || !llm || typeof llm.prepareCall !== 'function' || typeof llm.listProviders !== 'function'
    || typeof llm.providerRetryPolicy !== 'function' || typeof resolveCostProof !== 'function') {
    throw new Error('dsh-model-trial-transport-unavailable');
  }
  let generation = 0;
  let disposed = false;
  let invalidated = false;
  const approvals = new Map();
  let capability;

  function runtimeCurrent() {
    return !disposed && !invalidated && store.modelTrialLlmRuntime === llm && store.modelTrialCapability === capability;
  }

  function resolve(scope) {
    if (!runtimeCurrent()) return null;
    const providers = providersOf(llm);
    if (!providers?.some((provider) => provider.id === scope.providerId)) return null;
    const retryPolicy = retryPolicyOf(llm, scope.providerId);
    if (!retryPolicy) return null;
    const retryPolicyDigest = modelTrialDigest(retryPolicy);
    let raw;
    try { raw = resolveCostProof(scope); } catch { return null; }
    if (!raw || typeof raw.then === 'function' || raw.kind === 'blocked') return null;
    const verified = evaluateModelTrialCostProof(raw, { ...scope, retryPolicyDigest }, now());
    return verified ? { proof: verified, retryPolicyDigest } : null;
  }

  async function prepareModelTrial(preparation) {
    if (!runtimeCurrent() || !preparation?.id || !preparation.requestPayload
      || preparation.requestDigest !== modelTrialDigest(preparation.requestPayload)) {
      throw new Error('dsh-model-trial-runtime-stale');
    }
    const request = preparation.requestPayload;
    if (request.config?.provider !== preparation.providerId || request.config?.model !== preparation.modelId) {
      throw new Error('dsh-model-trial-preparation-invalid');
    }
    if (store.listModelTrialAttempts().some((attempt) => attempt.preparationId === preparation.id)) {
      throw new Error('dsh-model-trial-preparation-consumed');
    }
    const seed = modelTrialRequestPayload(preparation.providerId, preparation.modelId);
    const prepared = await llm.prepareCall(seed.config);
    if (!runtimeCurrent()) throw new Error('dsh-model-trial-runtime-stale');
    if (!prepared || !prepared.config || typeof prepared.stream !== 'function') {
      throw new Error('dsh-model-trial-materialized-controls-unavailable');
    }
    const payload = {
      ...seed,
      config: prepared.config,
    };
    const expectedConfig = modelTrialRequestPayload(preparation.providerId, preparation.modelId, payload.config);
    if (modelTrialDigest(expectedConfig) !== modelTrialDigest(payload)) {
      throw new Error('dsh-model-trial-materialized-controls-invalid');
    }
    const result = store.materializeModelTrialRequest(preparation.id,
      modelTrialSignature({ providerId: preparation.providerId, modelId: preparation.modelId, currency: preparation.currency,
        amountCeiling: preparation.amountCeiling, billingBasis: preparation.billingBasis }),
      preparation.requestDigest, payload.config);
    if (!runtimeCurrent()) throw new Error('dsh-model-trial-runtime-stale');
    return result;
  }

  function isCurrentApproval(approval, scope) {
    if (!runtimeCurrent() || !approval || approvals.get(approval.approvalId)?.generation !== generation) return false;
    const currentScope = store.getModelTrialCostScope(scope.preparationId);
    if (!currentScope || currentScope.requestDigest !== scope.requestDigest || currentScope.configDigest !== scope.configDigest
      || currentScope.conditionConfirmationId !== scope.conditionConfirmationId
      || currentScope.contractContentDigest !== scope.contractContentDigest || currentScope.providerId !== scope.providerId
      || currentScope.modelId !== scope.modelId || currentScope.amountCeiling !== scope.amountCeiling) return false;
    const resolved = resolve(currentScope);
    const cached = approvals.get(approval.approvalId);
    return Boolean(resolved && cached && cached.proof.proofDigest === resolved.proof.proofDigest
      && cached.retryPolicyDigest === resolved.retryPolicyDigest && approval.costProofDigest === resolved.proof.proofDigest
      && approval.runtimeGeneration === generation && approval.costPolicyValidUntil === resolved.proof.validUntil
      && approval.requestDigest === currentScope.requestDigest && approval.configDigest === currentScope.configDigest
      && approval.quoteExpiresAt > now() && approval.approvalExpiresAt > now());
  }

  const sender = createDshModelTrialSender(llm, {
    validateAttempt: (request, policy) => store.validateModelTrialSenderAttempt(request, policy) && capability.isPolicyCurrent(policy),
    recordTerminalReceipt: (request, policy, terminalKind) => store.recordModelTrialTerminalReceipt(request, policy, terminalKind),
  });

  capability = {
    prepareModelTrial,
    isAvailable() {
      if (!runtimeCurrent()) return false;
      return store.listModelTrialPreparations().some((preparation) => {
        const scope = store.getModelTrialCostScope(preparation.id);
        return Boolean(scope && resolve(scope));
      });
    },
    isAvailableFor(preparation) {
      if (!runtimeCurrent() || !preparation?.id) return false;
      const scope = store.getModelTrialCostScope(preparation.id);
      return Boolean(scope && resolve(scope));
    },
    getDiagnostic(preparation) {
      const providers = providersOf(llm);
      const registered = providers?.some((provider) => provider.id === preparation.providerId) === true;
      const scope = store.getModelTrialCostScope(preparation.id);
      const cost = scope && registered ? resolve(scope) : null;
      return {
        preparationId: preparation.id,
        routeStatus: providers ? registered ? 'registered' : 'not_registered' : 'unavailable',
        modelStatus: 'not_checked', credentialStatus: 'dsh_internal_selection',
        providerAdapterAttested: false, credentialBindingAttested: false,
        upstreamSingleAttemptVerified: Boolean(cost?.proof.singleAttemptEvidenceId),
        paidFallbackDisabled: Boolean(cost?.proof.noPaidFallbackEvidenceId),
        amountCeilingSupported: Boolean(cost), trustedCostReceiptSupported: false,
        supplierBillingReceiptSupported: false,
        sendAvailable: Boolean(cost && runtimeCurrent()),
        blockers: [
          ...(!registered ? ['provider-route-unavailable'] : []),
          ...(!cost ? ['trusted-fee-policy-unavailable-or-out-of-scope'] : []),
        ],
        information: ['supplier-billing-receipt-unavailable'],
        costPolicyId: cost?.proof.policyId ?? null,
        costPolicyVersion: cost?.proof.version ?? null,
        requestDigest: scope?.requestDigest ?? null,
        configDigest: scope?.configDigest ?? null,
      };
    },
    authorize(scope) {
      if (!runtimeCurrent()) throw new Error('dsh-model-trial-runtime-stale');
      const resolved = resolve(scope);
      if (!resolved) throw new Error('dsh-model-trial-cost-proof-unavailable');
      const approvalId = `approval.${randomUUID()}`;
      const quoteId = `quote.${randomUUID()}`;
      const expiresAt = Math.min(resolved.proof.validUntil, now() + 30_000);
      const approval = Object.freeze({
        approvalId, quoteId, preparationId: scope.preparationId, inputSignature: scope.inputSignature,
        providerId: scope.providerId, modelId: scope.modelId, currency: scope.currency, amountCeiling: scope.amountCeiling,
        quotedTotal: resolved.proof.quotedTotal, promptId: scope.promptId, prompt: scope.prompt, requestCount: 1,
        quoteTrusted: true, forceSingleRequest: true, paidFallback: false, routeAssurance: MODEL_TRIAL_ROUTE_ASSURANCE,
        approvalExpiresAt: expiresAt, quoteExpiresAt: expiresAt,
        requestDigest: scope.requestDigest, configDigest: scope.configDigest,
        costProofId: resolved.proof.policyId, costProofVersion: resolved.proof.version, costProofDigest: resolved.proof.proofDigest,
        costPolicyValidUntil: resolved.proof.validUntil, runtimeGeneration: generation,
        retryPolicyDigest: resolved.retryPolicyDigest, supplierName: resolved.proof.supplierName,
        destinationId: resolved.proof.destinationId, retentionPolicyDigest: resolved.proof.retentionPolicyDigest,
      });
      approvals.set(approvalId, { generation, proof: resolved.proof, retryPolicyDigest: resolved.retryPolicyDigest });
      return approval;
    },
    validateApproval(approval, scope) { return isCurrentApproval(approval, scope); },
    isPolicyCurrent(policy) {
      const item = approvals.get(policy.approvalId);
      if (!item || item.generation !== generation || !runtimeCurrent() || policy.runtimeGeneration !== generation
        || policy.costPolicyValidUntil <= now()) return false;
      const scope = store.getModelTrialCostScope(policy.preparationId);
      return Boolean(scope && isCurrentApproval({ ...policy }, scope));
    },
    async send(request, policy) {
      if (!capability.isPolicyCurrent(policy)) throw new Error('dsh-model-trial-cost-proof-stale');
      const result = await sender(request, policy);
      approvals.delete(policy.approvalId);
      return result;
    },
    invalidate() { if (invalidated || disposed) return; invalidated = true; generation += 1; approvals.clear(); },
    dispose() { if (disposed) return; disposed = true; generation += 1; approvals.clear(); },
  };
  return capability;
}
