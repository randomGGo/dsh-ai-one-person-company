import { createHash } from 'node:crypto';
import { stableJsonString } from '../shared/stable-json.mjs';

const PROOF_FIELDS = [
  'kind', 'policyId', 'version', 'sourceDigest', 'validFrom', 'validUntil', 'providerId', 'modelId', 'currency',
  'supplierName', 'destinationId', 'retentionPolicyDigest', 'requestDigest', 'configDigest', 'maxPromptBytes',
  'retryPolicyDigest', 'maxInputTokens', 'maxOutputTokens', 'billableCategories', 'chargeCoverage', 'charges', 'singleAttemptEvidenceId', 'noPaidFallbackEvidenceId',
];
const CHARGE_FIELDS = ['category', 'quantityMax', 'rateNumeratorMinor', 'rateDenominator'];
const COVERAGE_FIELDS = ['category', 'mode', 'evidenceId', 'coveredBy'];
const BILLABLE_CATEGORIES = new Set(['input_tokens', 'output_tokens', 'reasoning_tokens', 'cache_read_tokens', 'cache_write_tokens', 'request_fee', 'image_inputs', 'tool_calls', 'external_lookup']);
const CURRENCY_DIGITS = Object.freeze({ USD: 2 });

function plainRecord(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    if (Reflect.ownKeys(value).length !== fields.length) return null;
    const snapshot = {};
    for (const field of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
      snapshot[field] = descriptor.value;
    }
    return snapshot;
  } catch { return null; }
}

export function modelTrialDigest(value) {
  return createHash('sha256').update(stableJsonString(value), 'utf8').digest('hex');
}

function amountToMicros(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/.test(value)) return null;
  const [whole, rawFraction = ''] = value.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(rawFraction.padEnd(6, '0') || '0');
}

function exactPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function quoteCost(proof, scope) {
  const charges = [];
  const seen = new Set();
  if (!Array.isArray(proof.charges) || !Array.isArray(proof.billableCategories) || !Array.isArray(proof.chargeCoverage)
    || proof.billableCategories.length === 0 || proof.chargeCoverage.length !== BILLABLE_CATEGORIES.size) return null;
  for (const raw of proof.charges) {
    const charge = plainRecord(raw, CHARGE_FIELDS);
    if (!charge || typeof charge.category !== 'string' || !BILLABLE_CATEGORIES.has(charge.category) || seen.has(charge.category)
      || !Number.isSafeInteger(charge.quantityMax) || charge.quantityMax < 0
      || typeof charge.rateNumeratorMinor !== 'string' || !/^\d{1,30}$/.test(charge.rateNumeratorMinor)
      || typeof charge.rateDenominator !== 'string' || !/^[1-9]\d{0,29}$/.test(charge.rateDenominator)) return null;
    seen.add(charge.category);
    charges.push(charge);
  }
  const declared = new Set(proof.billableCategories);
  if (declared.size !== proof.billableCategories.length || declared.size !== seen.size
    || [...declared].some((category) => !BILLABLE_CATEGORIES.has(category) || !seen.has(category))) return null;
  const coverage = new Map();
  for (const raw of proof.chargeCoverage) {
    const row = plainRecord(raw, COVERAGE_FIELDS);
    if (!row || !BILLABLE_CATEGORIES.has(row.category) || coverage.has(row.category)
      || !['rate', 'included', 'not-applicable'].includes(row.mode) || typeof row.evidenceId !== 'string' || !row.evidenceId.trim()
      || (row.mode === 'included' ? typeof row.coveredBy !== 'string' || !BILLABLE_CATEGORIES.has(row.coveredBy) : row.coveredBy !== null)) return null;
    coverage.set(row.category, row);
  }
  if (coverage.size !== BILLABLE_CATEGORIES.size || [...BILLABLE_CATEGORIES].some((category) => !coverage.has(category))) return null;
  for (const [category, row] of coverage) {
    if (row.mode === 'rate' && !seen.has(category)) return null;
    if (row.mode !== 'rate' && seen.has(category)) return null;
    if (row.mode === 'included' && !coverage.has(row.coveredBy)) return null;
    if (row.mode === 'included') {
      const visited = new Set([category]);
      let included = coverage.get(row.coveredBy);
      while (included?.mode === 'included') {
        if (visited.has(included.category)) return null;
        visited.add(included.category);
        included = coverage.get(included.coveredBy);
      }
      if (!included || included.mode === 'not-applicable') return null;
    }
  }
  if (!seen.has('input_tokens') || !seen.has('output_tokens') || !seen.has('request_fee')) return null;
  const bound = Object.fromEntries(charges.map((charge) => [charge.category, charge.quantityMax]));
  if (bound.request_fee !== 1 || bound.input_tokens !== proof.maxInputTokens || bound.output_tokens !== proof.maxOutputTokens
    || proof.maxOutputTokens !== scope.config.maxTokens
    || (bound.reasoning_tokens !== undefined && bound.reasoning_tokens !== proof.maxOutputTokens)
    || (bound.cache_read_tokens !== undefined && bound.cache_read_tokens !== proof.maxInputTokens)
    || (bound.cache_write_tokens !== undefined && bound.cache_write_tokens !== proof.maxInputTokens)
    || !Array.isArray(scope.tools) || scope.tools.length !== 0
    || !Array.isArray(scope.messages) || scope.messages.some((message) => message.content.some((part) => part.type !== 'text'))) return null;
  let totalMinor = 0n;
  for (const charge of charges) {
    const product = BigInt(charge.quantityMax) * BigInt(charge.rateNumeratorMinor);
    const denominator = BigInt(charge.rateDenominator);
    totalMinor += (product + denominator - 1n) / denominator;
  }
  const capMicros = amountToMicros(scope.amountCeiling);
  if (capMicros === null || totalMinor * (10n ** BigInt(6 - CURRENCY_DIGITS[proof.currency])) > capMicros) return null;
  return { totalMinor, quotedTotal: formatMinor(totalMinor, CURRENCY_DIGITS[proof.currency]) };
}

function formatMinor(value, digits) {
  if (digits === 0) return value.toString();
  const scale = 10n ** BigInt(digits);
  return `${value / scale}.${(value % scale).toString().padStart(digits, '0')}`;
}

export function evaluateModelTrialCostProof(value, scope, now = Date.now()) {
  const proof = plainRecord(value, PROOF_FIELDS);
  if (!proof || proof.kind !== 'verified-dsh-fee-policy' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(proof.policyId)
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/.test(proof.version) || !/^[a-f0-9]{64}$/.test(proof.sourceDigest)
    || !Number.isSafeInteger(proof.validFrom) || !Number.isSafeInteger(proof.validUntil) || proof.validFrom > now || proof.validUntil <= now
    || proof.providerId !== scope.providerId || proof.modelId !== scope.modelId || proof.currency !== scope.currency
    || !Object.hasOwn(CURRENCY_DIGITS, proof.currency)
    || proof.supplierName !== scope.supplierName || proof.retentionPolicyDigest !== scope.contractContentDigest
    || proof.requestDigest !== scope.requestDigest || proof.configDigest !== scope.configDigest
    || proof.retryPolicyDigest !== scope.retryPolicyDigest || !/^[a-f0-9]{64}$/.test(proof.retryPolicyDigest)
    || typeof proof.destinationId !== 'string' || !proof.destinationId.trim()
    || !exactPositiveInteger(proof.maxPromptBytes) || !exactPositiveInteger(proof.maxInputTokens)
    || !exactPositiveInteger(proof.maxOutputTokens) || typeof proof.singleAttemptEvidenceId !== 'string' || !proof.singleAttemptEvidenceId.trim()
    || typeof proof.noPaidFallbackEvidenceId !== 'string' || !proof.noPaidFallbackEvidenceId.trim()) return null;
  const prompt = scope.messages?.[0]?.content?.[0]?.text;
  if (typeof prompt !== 'string' || Buffer.byteLength(prompt, 'utf8') > proof.maxPromptBytes) return null;
  const cost = quoteCost(proof, scope);
  if (!cost) return null;
  const proofDigest = modelTrialDigest(proof);
  return Object.freeze({
    policyId: proof.policyId, version: proof.version, sourceDigest: proof.sourceDigest, proofDigest,
    validUntil: proof.validUntil, providerId: proof.providerId, modelId: proof.modelId, currency: proof.currency,
    supplierName: proof.supplierName, destinationId: proof.destinationId, retentionPolicyDigest: proof.retentionPolicyDigest,
    requestDigest: proof.requestDigest, configDigest: proof.configDigest, maxPromptBytes: proof.maxPromptBytes,
    retryPolicyDigest: proof.retryPolicyDigest,
    maxInputTokens: proof.maxInputTokens, maxOutputTokens: proof.maxOutputTokens,
    billableCategories: Object.freeze([...proof.billableCategories]), charges: Object.freeze(proof.charges.map((charge) => Object.freeze({ ...charge }))),
    quotedTotal: cost.quotedTotal, totalMinor: cost.totalMinor.toString(),
    singleAttemptEvidenceId: proof.singleAttemptEvidenceId, noPaidFallbackEvidenceId: proof.noPaidFallbackEvidenceId,
  });
}

// RC5 currently has no reviewed local tariff and complete billable-bound policy.
// A verified source must be added here after source-backed rate/bound review.
export function resolveTrustedModelTrialCostProof(_scope) {
  return { kind: 'blocked', code: 'trusted-fee-policy-unavailable' };
}
