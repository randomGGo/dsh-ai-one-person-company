const DRAFT_FIELDS = ['supplierName', 'providerId', 'chargePolicy', 'retentionPolicy'];
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;

function requiredText(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new Error(`invalid-${field}`);
  return value.trim();
}

export function normalizeLongTermModelContractDraft(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid-long-term-model-contract-draft');
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('invalid-long-term-model-contract-draft');
  const keys = Reflect.ownKeys(input);
  if (keys.some((key) => typeof key !== 'string' || (!DRAFT_FIELDS.includes(key) && key !== 'expectedContentDigest'))
    || DRAFT_FIELDS.some((field) => !keys.includes(field)) || keys.length > DRAFT_FIELDS.length + 1) {
    throw new Error('invalid-long-term-model-contract-draft');
  }
  const values = Object.create(null);
  for (const field of DRAFT_FIELDS) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid-long-term-model-contract-draft');
    values[field] = descriptor.value;
  }
  const supplierName = requiredText(values.supplierName, 'supplier-name', 120);
  const providerId = requiredText(values.providerId, 'provider-id', 120);
  if (values.providerId !== providerId || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(providerId)) {
    throw new Error('invalid-provider-id');
  }
  const chargePolicy = requiredText(values.chargePolicy, 'charge-policy', 600);
  const retentionPolicy = requiredText(values.retentionPolicy, 'retention-policy', 600);
  const draft = { supplierName, providerId, chargePolicy, retentionPolicy };
  if (Object.hasOwn(input, 'expectedContentDigest')) {
    const expectedContentDigest = Object.getOwnPropertyDescriptor(input, 'expectedContentDigest')?.value;
    if (expectedContentDigest !== null && (typeof expectedContentDigest !== 'string' || !DIGEST_PATTERN.test(expectedContentDigest))) throw new Error('invalid-long-term-model-contract-baseline');
    draft.expectedContentDigest = expectedContentDigest;
  }
  return draft;
}

export const LONG_TERM_MODEL_CONTRACT_DIGEST_VERSION = 'dsh-long-term-model-contract-v1';

export function longTermModelContractFingerprintPayload(input) {
  const draft = normalizeLongTermModelContractDraft(input);
  return JSON.stringify({
    version: LONG_TERM_MODEL_CONTRACT_DIGEST_VERSION,
    supplierName: draft.supplierName,
    providerId: draft.providerId,
    chargePolicy: draft.chargePolicy,
    retentionPolicy: draft.retentionPolicy,
    contentScope: 'synthetic_only',
    credentialPolicy: 'local_user_configuration',
  });
}

export async function longTermModelContractContentDigest(input) {
  const bytes = new TextEncoder().encode(longTermModelContractFingerprintPayload(input));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}