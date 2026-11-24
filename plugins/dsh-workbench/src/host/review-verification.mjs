import { createHash, createPublicKey, verify } from 'node:crypto';
import { reviewResultPayload } from '../shared/review-result-binding.mjs';

export { stableJson } from '../shared/stable-json.mjs';

const REVIEW_DOMAIN = 'dsh-workbench-independent-review';

export function digestReviewResult(handoffId, sessionId, result) {
  return createHash('sha256')
    .update(reviewResultPayload(handoffId, sessionId, result), 'utf8')
    .digest('hex');
}

export function loadReviewerPublicKeys(value) {
  if (value == null || value === '') return new Map();
  let entries;
  try { entries = JSON.parse(value); } catch { throw new Error('invalid-reviewer-key-config'); }
  if (!Array.isArray(entries)) throw new Error('invalid-reviewer-key-config');
  const reviewers = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some((key) => !['reviewerId', 'publicKeyPem'].includes(key))
      || typeof entry.reviewerId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(entry.reviewerId)
      || typeof entry.publicKeyPem !== 'string' || !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\r?\n?$/.test(entry.publicKeyPem.trim())) throw new Error('invalid-reviewer-key-config');
    let publicKey;
    try { publicKey = createPublicKey(entry.publicKeyPem); } catch { throw new Error('invalid-reviewer-key-config'); }
    if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('invalid-reviewer-key-config');
    const keys = reviewers.get(entry.reviewerId) ?? [];
    const fingerprint = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
    if (keys.some((key) => createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex') === fingerprint)) throw new Error('invalid-reviewer-key-config');
    reviewers.set(entry.reviewerId, [...keys, publicKey]);
  }
  return reviewers;
}

export function independentReviewPayload(request, input) {
  return JSON.stringify([
    REVIEW_DOMAIN,
    1,
    request.id,
    request.handoffId,
    request.sessionId,
    request.resultDigest,
    request.authorizationRef,
    input.reviewerId,
    input.decision,
    input.evidence,
  ]);
}

export function verifyIndependentReviewSignature(reviewers, reviewerId, payload, signature) {
  const publicKeys = reviewers.get(reviewerId);
  if (!publicKeys?.length) throw new Error('reviewer-not-trusted');
  if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) throw new Error('invalid-review-signature');
  const bytes = Buffer.from(signature, 'base64url');
  if (bytes.length !== 64 || bytes.toString('base64url') !== signature) throw new Error('invalid-review-signature');
  for (const publicKey of publicKeys) {
    if (verify(null, Buffer.from(payload, 'utf8'), publicKey, bytes)) {
      return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
    }
  }
  throw new Error('invalid-review-signature');
}
