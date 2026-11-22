import { createHash } from 'node:crypto';
import { executionPermissionScopeSignature, prepareExecutionPermissionScope } from './execution-permissions.mjs';

export const OS_RUNNER_ID = 'mxc-os-runner-v1';
export const OS_RUNNER_POLICY_SIGNATURE = createHash('sha256')
  .update('dsh-workbench:mxc-os-runner:v1:project-files+exact-argv:deny-network:no-dacl-fallback', 'utf8')
  .digest('hex');

const CAPABILITIES = new Set(['project_files', 'terminal', 'network']);
const TIERS = new Set(['base-container', 'appcontainer-bfs']);
const IDENTITY_FIELDS = [
  'kind', 'enforcementLayer', 'status', 'hostPlatform', 'hostOsVersion', 'hostOsRelease', 'supportedOsVersion',
  'runnerId', 'handoffId', 'grantId', 'permissionRequestId', 'scopeSignature', 'planDigest',
  'policySignature', 'authorizationRef', 'expiresAt', 'receiptExpiresAt', 'backendId', 'backendVersion',
  'sdkVersion', 'nativeBinarySha256', 'minimumOsVersion', 'minimumVersionVerified',
  'minimumVersionEvidenceRef', 'minimumVersion', 'tier', 'needsDaclAugmentation', 'componentState', 'capabilities', 'evidenceRef',
  'hostValidationScope', 'hostValidationRecordId', 'hostFingerprint', 'hostValidationEvidenceSha256',
  'hostValidationExpiresAt', 'sdkTreeSha256', 'koffiTreeSha256', 'semverTreeSha256', 'koffiNativeTreeSha256',
  'wireRequestSha256', 'probeWarnings',
];
const BINDING_FIELDS = [
  'hostPlatform', 'hostOsVersion', 'hostOsRelease', 'runnerId', 'handoffId', 'grantId', 'permissionRequestId',
  'scopeSignature', 'planDigest', 'policySignature', 'authorizationRef', 'expiresAt',
  'backendId', 'backendVersion', 'sdkVersion', 'nativeBinarySha256', 'supportedOsVersion', 'minimumOsVersion',
  'minimumVersionVerified', 'minimumVersionEvidenceRef', 'minimumVersion', 'tier', 'needsDaclAugmentation',
  'componentState', 'capabilities', 'evidenceRef',
  'hostValidationScope', 'hostValidationRecordId', 'hostFingerprint', 'hostValidationEvidenceSha256',
  'hostValidationExpiresAt', 'sdkTreeSha256', 'koffiTreeSha256', 'semverTreeSha256', 'koffiNativeTreeSha256',
  'wireRequestSha256', 'probeWarnings',
];

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isDigest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function requiredCapabilities(scope) {
  const tools = new Set(scope?.tools ?? []);
  const effects = new Set(scope?.sideEffects ?? []);
  const required = [];
  if (tools.has('project_files') || tools.has('terminal') || effects.has('write_project_files')) required.push('project_files');
  if (tools.has('terminal')) required.push('terminal');
  if (tools.has('terminal') || tools.has('browser') || tools.has('public_network')
    || ['contact_external_service', 'publish_or_send', 'purchase_or_payment'].some((effect) => effects.has(effect))) required.push('network');
  return required;
}

export function captureOsExecutionEvidence(expected, evidence, { hostPlatform, hostOsVersion, now = Date.now() } = {}) {
  if (!expected || typeof expected !== 'object' || !evidence || typeof evidence !== 'object'
    || Array.isArray(evidence) || !Number.isSafeInteger(now) || hostPlatform !== 'win32' || !isText(hostOsVersion)
    || expected.mode !== 'os-prepared-proof' || expected.hostPlatform !== hostPlatform
    || expected.hostOsVersion !== hostOsVersion || expected.runnerId !== OS_RUNNER_ID
    || expected.policySignature !== OS_RUNNER_POLICY_SIGNATURE || !isText(expected.handoffId)
    || !isText(expected.grantId) || !isText(expected.permissionRequestId)
    || !isDigest(expected.planDigest)
    || expected.authorizationRef !== `owner-grant:${expected.grantId}`
    || !Number.isSafeInteger(expected.expiresAt) || expected.expiresAt <= now) throw new Error('os-execution-evidence-invalid');
  let normalizedScope;
  try { normalizedScope = prepareExecutionPermissionScope(expected.scope); } catch { throw new Error('os-execution-evidence-scope-invalid'); }
  if (normalizedScope.handoffId !== expected.handoffId
    || executionPermissionScopeSignature(normalizedScope) !== expected.scopeSignature) {
    throw new Error('os-execution-evidence-scope-invalid');
  }
  const identity = {};
  for (const field of IDENTITY_FIELDS) {
    if (field === 'capabilities') identity[field] = Array.isArray(evidence[field]) ? [...evidence[field]].sort() : evidence[field];
    else if (field === 'probeWarnings') identity[field] = Array.isArray(evidence[field]) ? [...evidence[field]] : evidence[field];
    else if (field !== 'hostOsRelease' || evidence[field] !== undefined) identity[field] = evidence[field];
  }
  if (identity.hostOsRelease !== undefined && !isText(identity.hostOsRelease)) throw new Error('os-execution-evidence-untrusted');
  if (identity.kind !== 'environment_capability_readiness' || identity.enforcementLayer !== 'host_validation_record+request_probe'
    || identity.status !== 'host_validated' || identity.hostPlatform !== hostPlatform
    || identity.hostOsVersion !== hostOsVersion || identity.supportedOsVersion !== hostOsVersion
    || identity.runnerId !== OS_RUNNER_ID || identity.policySignature !== OS_RUNNER_POLICY_SIGNATURE
    || identity.componentState !== 'available' || !isText(identity.handoffId) || !isText(identity.grantId)
    || !isText(identity.permissionRequestId) || identity.scopeSignature !== expected.scopeSignature
    || !isDigest(identity.planDigest) || !isText(identity.authorizationRef)
    || !Number.isSafeInteger(identity.expiresAt) || identity.expiresAt <= now
    || !Number.isSafeInteger(identity.receiptExpiresAt) || identity.receiptExpiresAt <= now || identity.receiptExpiresAt > identity.expiresAt
    || identity.backendId !== 'mxc-processcontainer' || !isText(identity.backendVersion)
    || identity.sdkVersion !== '1.0.1' || !isDigest(identity.nativeBinarySha256)
    || identity.minimumOsVersion !== 'unknown'
    || identity.minimumVersionVerified !== false || identity.minimumVersion !== 'unknown'
    || !TIERS.has(identity.tier) || identity.needsDaclAugmentation !== false
    || !Array.isArray(identity.capabilities) || identity.capabilities.some((item) => !CAPABILITIES.has(item))
    || requiredCapabilities(expected.scope).some((capability) => !identity.capabilities.includes(capability))
    || identity.backendVersion !== `${identity.sdkVersion}:${identity.tier}`
    || identity.hostValidationScope !== 'current-host-fixed-policy'
    || !isText(identity.hostValidationRecordId) || !isDigest(identity.hostFingerprint)
    || !isDigest(identity.hostValidationEvidenceSha256)
    || !Number.isSafeInteger(identity.hostValidationExpiresAt) || identity.hostValidationExpiresAt <= now
    || identity.hostValidationExpiresAt < identity.receiptExpiresAt
    || !isDigest(identity.sdkTreeSha256) || !isDigest(identity.koffiTreeSha256)
    || !isDigest(identity.semverTreeSha256) || !isDigest(identity.koffiNativeTreeSha256)
    || !isDigest(identity.wireRequestSha256)
    || !Array.isArray(identity.probeWarnings) || identity.probeWarnings.some((item) => typeof item !== 'string')
    || !isText(identity.evidenceRef)) throw new Error('os-execution-evidence-untrusted');
  for (const field of BINDING_FIELDS) {
    const expectedValue = field === 'capabilities' && Array.isArray(expected[field])
      ? [...expected[field]].sort() : expected[field];
    if (expectedValue !== undefined && canonical(expectedValue) !== canonical(identity[field])) {
      throw new Error('os-execution-evidence-binding-mismatch');
    }
  }
  const digest = createHash('sha256').update(canonical(identity), 'utf8').digest('hex');
  if (expected.environmentEvidenceDigest !== undefined && (!isDigest(expected.environmentEvidenceDigest)
    || expected.environmentEvidenceDigest !== digest)) {
    throw new Error('os-execution-evidence-identity-changed');
  }
  return Object.freeze({ identity: freezeDeep(identity), digest });
}
