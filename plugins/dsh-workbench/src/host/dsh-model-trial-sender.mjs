import { modelTrialRequestPayload, MODEL_TRIAL_PROMPT, MODEL_TRIAL_PROMPT_ID, MODEL_TRIAL_ROUTE_ASSURANCE } from '../shared/model-trial.mjs';
import { modelTrialDigest } from './dsh-model-trial-cost-proof.mjs';

const REQUEST_FIELDS = ['providerId', 'modelId', 'routeAssurance', 'promptId', 'prompt', 'requestCount', 'config', 'messages', 'tools', 'requestDigest', 'configDigest'];
const IDENTITY_FIELDS = ['attemptId', 'preparationId', 'approvalId', 'quoteId', 'inputDigest', 'providerId', 'modelId'];
const POLICY_FIELDS = IDENTITY_FIELDS.concat([
  'currency', 'amountCeiling', 'quotedTotal', 'requestCount', 'approvalExpiresAt', 'quoteExpiresAt',
  'forceSingleRequest', 'paidFallback', 'routeAssurance', 'conditionConfirmationId', 'contractContentDigest',
  'requestDigest', 'configDigest', 'costProofId', 'costProofVersion', 'costProofDigest', 'costPolicyValidUntil',
  'runtimeGeneration', 'retryPolicyDigest', 'supplierName', 'destinationId', 'retentionPolicyDigest',
]);

function copyData(value) {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  if (Array.isArray(value)) {
    const copy = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid-dsh-model-trial-data');
      copy.push(copyData(descriptor.value));
    }
    if (Reflect.ownKeys(value).some((key) => key !== 'length' && (!/^\d+$/.test(key) || Number(key) >= value.length))) throw new Error('invalid-dsh-model-trial-data');
    return Object.freeze(copy);
  }
  if (typeof value !== 'object') throw new Error('invalid-dsh-model-trial-data');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('invalid-dsh-model-trial-data');
  const copy = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') throw new Error('invalid-dsh-model-trial-data');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid-dsh-model-trial-data');
    copy[key] = copyData(descriptor.value);
  }
  return Object.freeze(copy);
}

function exactRecord(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    if (Reflect.ownKeys(value).length !== fields.length) return null;
    const snapshot = {};
    for (const field of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
      snapshot[field] = ['config', 'messages', 'tools'].includes(field) ? copyData(descriptor.value) : descriptor.value;
    }
    return Object.freeze(snapshot);
  } catch { return null; }
}

// Internal low-level sender. Host owns the Store callbacks and the only proof source.
// One prepared stream does not itself attest upstream attempts or supplier billing.
export function createDshModelTrialSender(llm, { validateAttempt, recordTerminalReceipt } = {}) {
  if (!llm || typeof llm.prepareCall !== 'function') throw new Error('dsh-model-trial-prepared-call-unavailable');
  if (typeof validateAttempt !== 'function') throw new Error('dsh-model-trial-authorization-recheck-unavailable');
  if (typeof recordTerminalReceipt !== 'function') throw new Error('dsh-model-trial-receipt-storage-unavailable');
  const consumedAttemptIds = new Set();
  return async function send(request, policy) {
    const requestSnapshot = exactRecord(request, REQUEST_FIELDS);
    const policySnapshot = exactRecord(policy, POLICY_FIELDS);
    let canonicalRequestDigest = null;
    try {
      if (requestSnapshot) canonicalRequestDigest = modelTrialDigest(modelTrialRequestPayload(
        requestSnapshot.providerId, requestSnapshot.modelId, requestSnapshot.config));
    } catch {}
    if (!requestSnapshot || !policySnapshot || requestSnapshot.promptId !== MODEL_TRIAL_PROMPT_ID
      || requestSnapshot.routeAssurance !== MODEL_TRIAL_ROUTE_ASSURANCE
      || requestSnapshot.prompt !== MODEL_TRIAL_PROMPT || requestSnapshot.requestCount !== 1
      || typeof requestSnapshot.providerId !== 'string' || !requestSnapshot.providerId
      || typeof requestSnapshot.modelId !== 'string' || !requestSnapshot.modelId
      || IDENTITY_FIELDS.some((field) => typeof policySnapshot[field] !== 'string' || !policySnapshot[field])
      || typeof policySnapshot.conditionConfirmationId !== 'string' || !policySnapshot.conditionConfirmationId
      || typeof policySnapshot.contractContentDigest !== 'string' || !/^[a-f0-9]{64}$/.test(policySnapshot.contractContentDigest)
      || requestSnapshot.providerId !== requestSnapshot.config.provider || requestSnapshot.modelId !== requestSnapshot.config.model
      || requestSnapshot.providerId !== policySnapshot.providerId || requestSnapshot.modelId !== policySnapshot.modelId
      || requestSnapshot.requestDigest !== policySnapshot.requestDigest || requestSnapshot.configDigest !== policySnapshot.configDigest
      || modelTrialDigest({ routeAssurance: requestSnapshot.routeAssurance, config: requestSnapshot.config,
        messages: requestSnapshot.messages, tools: requestSnapshot.tools, requestCount: requestSnapshot.requestCount }) !== requestSnapshot.requestDigest
      || canonicalRequestDigest !== requestSnapshot.requestDigest
      || modelTrialDigest(requestSnapshot.config) !== requestSnapshot.configDigest
      || policySnapshot.requestCount !== 1 || policySnapshot.forceSingleRequest !== true || policySnapshot.paidFallback !== false
      || policySnapshot.routeAssurance !== MODEL_TRIAL_ROUTE_ASSURANCE
      || !Number.isSafeInteger(policySnapshot.approvalExpiresAt) || !Number.isSafeInteger(policySnapshot.quoteExpiresAt)
      || !Number.isSafeInteger(policySnapshot.costPolicyValidUntil)
      || policySnapshot.approvalExpiresAt <= Date.now() || policySnapshot.quoteExpiresAt <= Date.now()
      || policySnapshot.costPolicyValidUntil <= Date.now()
      || typeof policySnapshot.costProofId !== 'string' || !policySnapshot.costProofId
      || typeof policySnapshot.costProofVersion !== 'string' || !policySnapshot.costProofVersion
      || typeof policySnapshot.costProofDigest !== 'string' || !/^[a-f0-9]{64}$/.test(policySnapshot.costProofDigest)
      || typeof policySnapshot.retryPolicyDigest !== 'string' || !/^[a-f0-9]{64}$/.test(policySnapshot.retryPolicyDigest)
      || typeof policySnapshot.destinationId !== 'string' || !policySnapshot.destinationId
      || typeof policySnapshot.supplierName !== 'string' || !policySnapshot.supplierName
      || typeof policySnapshot.retentionPolicyDigest !== 'string' || !/^[a-f0-9]{64}$/.test(policySnapshot.retentionPolicyDigest)
      || policySnapshot.requestDigest !== requestSnapshot.requestDigest || policySnapshot.configDigest !== requestSnapshot.configDigest) {
      throw new Error('dsh-model-trial-request-invalid');
    }
    if (consumedAttemptIds.has(policySnapshot.attemptId)) throw new Error('dsh-model-trial-attempt-already-consumed');
    consumedAttemptIds.add(policySnapshot.attemptId);
    const assertCurrent = () => {
      if (policySnapshot.approvalExpiresAt <= Date.now() || policySnapshot.quoteExpiresAt <= Date.now()
        || policySnapshot.costPolicyValidUntil <= Date.now()) throw new Error('dsh-model-trial-authorization-expired');
      const current = validateAttempt(requestSnapshot, policySnapshot);
      if (current && typeof current.then === 'function') {
        void Promise.resolve(current).catch(() => {});
        throw new Error('dsh-model-trial-authorization-recheck-must-be-synchronous');
      }
      if (current !== true) throw new Error('dsh-model-trial-authorization-no-longer-current');
    };
    assertCurrent();

    const prepared = await llm.prepareCall(requestSnapshot.config);
    if (!prepared || typeof prepared.stream !== 'function' || !prepared.config
      || modelTrialDigest(prepared.config) !== requestSnapshot.configDigest
      || (prepared.adapterDefaults && Reflect.ownKeys(prepared.adapterDefaults).length > 0)
      || modelTrialDigest(prepared.retryPolicy) !== policySnapshot.retryPolicyDigest) {
      throw new Error('dsh-model-trial-prepared-route-mismatch');
    }
    assertCurrent();
    const options = Object.freeze({ ...prepared.config, messages: requestSnapshot.messages, tools: requestSnapshot.tools });
    let terminalCount = 0;
    let terminalKind = null;
    try {
      for await (const chunk of prepared.stream(options)) {
        if (terminalCount !== 0) throw new Error('dsh-model-trial-terminal-outcome-unknown');
        if (chunk?.type !== 'finish') continue;
        terminalCount += 1;
        terminalKind = chunk.reason?.kind;
        if (terminalKind !== 'stop' && terminalKind !== 'max-tokens') throw new Error('dsh-model-trial-terminal-outcome-unknown');
      }
    } catch {
      throw new Error('dsh-model-trial-terminal-outcome-unknown');
    }
    if (terminalCount !== 1) throw new Error('dsh-model-trial-terminal-outcome-unknown');
    const stored = recordTerminalReceipt(requestSnapshot, policySnapshot, terminalKind);
    if (stored && typeof stored.then === 'function') {
      void Promise.resolve(stored).catch(() => {});
      throw new Error('dsh-model-trial-receipt-storage-must-be-synchronous');
    }
    if (stored !== true) throw new Error('dsh-model-trial-receipt-storage-failed');
    return {
      attemptId: policySnapshot.attemptId, preparationId: policySnapshot.preparationId, approvalId: policySnapshot.approvalId,
      quoteId: policySnapshot.quoteId, inputDigest: policySnapshot.inputDigest, providerId: policySnapshot.providerId, modelId: policySnapshot.modelId,
      accepted: true,
    };
  };
}
