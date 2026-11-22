import { createHash, randomUUID } from 'node:crypto';
import { validatePublicTopicSourceUrl } from '../shared/topic-exploration.mjs';
import { DEEPSEEK_SEARCH_API_BASE_URL, DEEPSEEK_SEARCH_API_PROVIDER_ID } from './public-topic-search-runtime.mjs';

const MAX_TTL_MINUTES = 24 * 60;
const PREVIEW_TTL_MS = 10 * 60_000;
const MAX_PENDING_PREVIEWS = 128;
const SCOPE_FIELDS = [
  'approvalId', 'topic', 'providerId', 'allowedHosts', 'expiresAt', 'inputClass',
  'networkAuthorization', 'feeAuthorization',
];

const OWNER_SCOPE_DDL = `
  CREATE TABLE IF NOT EXISTS workbench_public_topic_search_owner_scopes (
    approval_id TEXT PRIMARY KEY,
    topic TEXT NOT NULL CHECK(length(trim(topic)) BETWEEN 1 AND 120),
    scope_json TEXT NOT NULL,
    scope_digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','revoked','expired')),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    revoked_at INTEGER,
    replacement_approval_id TEXT
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_public_topic_search_owner_active_topic
    ON workbench_public_topic_search_owner_scopes(topic) WHERE status='active';
  CREATE TABLE IF NOT EXISTS workbench_public_topic_search_owner_audit (
    event_id TEXT PRIMARY KEY,
    approval_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('issued','replaced','revoked','expired')),
    scope_digest TEXT NOT NULL,
    related_approval_id TEXT,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_public_topic_search_owner_audit_approval
    ON workbench_public_topic_search_owner_audit(approval_id,created_at);
`;

const hash = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function readRecord(value, allowedKeys) {
  if (!isRecord(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== 'string' || !allowedKeys.includes(key))) return null;
  const result = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
    result[key] = descriptor.value;
  }
  return result;
}

function validHost(value) {
  if (typeof value !== 'string' || !value || value !== value.toLowerCase()) return false;
  try {
    const parsed = validatePublicTopicSourceUrl(`https://${value}/`);
    return new URL(parsed.canonicalUrl).hostname === value;
  } catch { return false; }
}

function normalizeProposal(input, now) {
  const value = readRecord(input, ['topic', 'allowedHosts', 'ttlMinutes']);
  if (!value || typeof value.topic !== 'string' || !value.topic.trim() || value.topic.trim().length > 120
    || !Number.isSafeInteger(value.ttlMinutes) || value.ttlMinutes < 1 || value.ttlMinutes > MAX_TTL_MINUTES
    || !Array.isArray(value.allowedHosts) || value.allowedHosts.length < 1 || value.allowedHosts.length > 30
    || !value.allowedHosts.every(validHost) || new Set(value.allowedHosts).size !== value.allowedHosts.length) {
    throw new Error('public-topic-search-authorization-input-invalid');
  }
  const topic = value.topic.trim();
  const expiresAt = now() + value.ttlMinutes * 60_000;
  if (!Number.isSafeInteger(expiresAt)) throw new Error('public-topic-search-authorization-expiry-invalid');
  const approvalId = randomUUID();
  return {
    approvalId,
    topic,
    providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID,
    allowedHosts: [...value.allowedHosts],
    expiresAt,
    inputClass: 'synthetic_only',
    networkAuthorization: {
      grantId: randomUUID(), approvalId, topic,
      endpointBaseUrl: DEEPSEEK_SEARCH_API_BASE_URL, expiresAt,
    },
    feeAuthorization: {
      grantId: randomUUID(), approvalId, topic,
      providerId: DEEPSEEK_SEARCH_API_PROVIDER_ID, maxRequests: 1, expiresAt,
    },
  };
}

function currentRow(store, topic, now) {
  const row = store.db.prepare(`SELECT approval_id,scope_json,scope_digest,expires_at,status,created_at
    FROM workbench_public_topic_search_owner_scopes WHERE topic=? AND status='active'`).get(topic);
  return row && row.expires_at > now() ? row : null;
}

function buildPreview(scope, replaces) {
  const previewDigest = hash({
    scope,
    replacesApprovalId: replaces?.approval_id ?? null,
    replacesScopeDigest: replaces?.scope_digest ?? null,
  });
  return {
    approvalId: scope.approvalId,
    topic: scope.topic,
    providerId: scope.providerId,
    endpointBaseUrl: DEEPSEEK_SEARCH_API_BASE_URL,
    allowedHosts: [...scope.allowedHosts],
    expiresAt: scope.expiresAt,
    inputClass: scope.inputClass,
    maxRequests: 1,
    includesOriginalSession: false,
    possibleFees: true,
    amountOrTokenHardCap: false,
    replacesApprovalId: replaces?.approval_id ?? null,
    previewDigest,
  };
}

function validPersistedScope(value, digest, now) {
  if (!isRecord(value) || Object.keys(value).length !== SCOPE_FIELDS.length
    || SCOPE_FIELDS.some((key) => !Object.hasOwn(value, key)) || hash(value) !== digest
    || typeof value.approvalId !== 'string' || typeof value.topic !== 'string'
    || value.providerId !== DEEPSEEK_SEARCH_API_PROVIDER_ID || value.inputClass !== 'synthetic_only'
    || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= now()
    || !Array.isArray(value.allowedHosts) || value.allowedHosts.length < 1 || value.allowedHosts.length > 30
    || !value.allowedHosts.every(validHost) || new Set(value.allowedHosts).size !== value.allowedHosts.length) return false;
  const network = value.networkAuthorization;
  const fee = value.feeAuthorization;
  return isRecord(network) && Object.keys(network).length === 5
    && network.approvalId === value.approvalId && network.topic === value.topic
    && network.endpointBaseUrl === DEEPSEEK_SEARCH_API_BASE_URL && network.expiresAt === value.expiresAt
    && typeof network.grantId === 'string'
    && isRecord(fee) && Object.keys(fee).length === 6
    && fee.approvalId === value.approvalId && fee.topic === value.topic
    && fee.providerId === value.providerId && fee.maxRequests === 1 && fee.expiresAt === value.expiresAt
    && typeof fee.grantId === 'string';
}

export function createPublicTopicSearchAuthorizationService({ store, isOwnerAction = () => false, now = Date.now } = {}) {
  if (!store?.db || typeof store.transaction !== 'function' || typeof isOwnerAction !== 'function' || typeof now !== 'function') {
    throw new TypeError('public-topic-search-authorization-dependencies-invalid');
  }
  store.db.exec(OWNER_SCOPE_DDL);
  const pendingPreviews = new Map();

  function owner() {
    let authorized = false;
    try { authorized = isOwnerAction() === true; } catch {}
    if (!authorized) throw new Error('public-topic-search-authorization-owner-required');
  }

  function prunePreviews() {
    const timestamp = now();
    for (const [digest, entry] of pendingPreviews) if (entry.previewExpiresAt <= timestamp) pendingPreviews.delete(digest);
  }

  function preview(input) {
    owner();
    prunePreviews();
    if (pendingPreviews.size >= MAX_PENDING_PREVIEWS) throw new Error('public-topic-search-authorization-preview-limit');
    const scope = normalizeProposal(input, now);
    const replaces = currentRow(store, scope.topic, now);
    const summary = buildPreview(scope, replaces);
    pendingPreviews.set(summary.previewDigest, {
      scope,
      replacesApprovalId: replaces?.approval_id ?? null,
      replacesScopeDigest: replaces?.scope_digest ?? null,
      previewExpiresAt: now() + PREVIEW_TTL_MS,
    });
    return summary;
  }

  function issue(input) {
    owner();
    const request = readRecord(input, [
      'expectedPreviewDigest', 'syntheticInputConfirmed', 'allowNetwork', 'acknowledgePossibleFees',
    ]);
    if (!request || typeof request.expectedPreviewDigest !== 'string') throw new Error('public-topic-search-authorization-preview-required');
    if (request.syntheticInputConfirmed !== true || request.allowNetwork !== true || request.acknowledgePossibleFees !== true) {
      throw new Error('public-topic-search-authorization-confirmations-required');
    }
    prunePreviews();
    const staged = pendingPreviews.get(request.expectedPreviewDigest);
    if (!staged) throw new Error('public-topic-search-authorization-preview-stale');
    const { scope } = staged;
    const scopeDigest = hash(scope);
    const issuedAt = now();
    const result = store.transaction(() => {
      const current = currentRow(store, scope.topic, now);
      if ((current?.approval_id ?? null) !== staged.replacesApprovalId
        || (current?.scope_digest ?? null) !== staged.replacesScopeDigest
        || buildPreview(scope, current).previewDigest !== request.expectedPreviewDigest) {
        throw new Error('public-topic-search-authorization-preview-stale');
      }
      if (scope.expiresAt <= now()) throw new Error('public-topic-search-authorization-expired');
      if (!current) {
        const expired = store.db.prepare(`SELECT approval_id,scope_digest FROM workbench_public_topic_search_owner_scopes
          WHERE topic=? AND status='active' AND expires_at<=?`).get(scope.topic, now());
        if (expired) {
          store.db.prepare(`UPDATE workbench_public_topic_search_owner_scopes SET status='expired',updated_at=?
            WHERE approval_id=? AND status='active' AND expires_at<=?`).run(issuedAt, expired.approval_id, now());
          store.db.prepare(`INSERT INTO workbench_public_topic_search_owner_audit
            (event_id,approval_id,action,scope_digest,created_at) VALUES(?,?,'expired',?,?)`)
            .run(randomUUID(), expired.approval_id, expired.scope_digest, issuedAt);
        }
      } else {
        const changed = store.db.prepare(`UPDATE workbench_public_topic_search_owner_scopes SET status='revoked',updated_at=?,revoked_at=?,replacement_approval_id=?
          WHERE approval_id=? AND status='active' AND scope_digest=? AND expires_at>?`)
          .run(issuedAt, issuedAt, scope.approvalId, current.approval_id, staged.replacesScopeDigest, issuedAt);
        if (Number(changed.changes) !== 1) throw new Error('public-topic-search-authorization-preview-stale');
        store.db.prepare(`INSERT INTO workbench_public_topic_search_owner_audit
          (event_id,approval_id,action,scope_digest,related_approval_id,created_at) VALUES(?,?,'replaced',?,?,?)`)
          .run(randomUUID(), current.approval_id, current.scope_digest, scope.approvalId, issuedAt);
      }
      store.db.prepare(`INSERT INTO workbench_public_topic_search_owner_scopes
        (approval_id,topic,scope_json,scope_digest,status,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,'active',?,?,?)`)
        .run(scope.approvalId, scope.topic, JSON.stringify(scope), scopeDigest, scope.expiresAt, issuedAt, issuedAt);
      store.db.prepare(`INSERT INTO workbench_public_topic_search_owner_audit
        (event_id,approval_id,action,scope_digest,created_at) VALUES(?,?,'issued',?,?)`)
        .run(randomUUID(), scope.approvalId, scopeDigest, issuedAt);
      return { ...buildPreview(scope, current), scopeDigest, status: 'active', createdAt: issuedAt };
    });
    pendingPreviews.delete(request.expectedPreviewDigest);
    return result;
  }

  function revoke(input) {
    owner();
    const request = readRecord(input, ['approvalId', 'expectedScopeDigest']);
    if (!request || typeof request.approvalId !== 'string' || typeof request.expectedScopeDigest !== 'string') {
      throw new Error('public-topic-search-authorization-revoke-input-invalid');
    }
    const revokedAt = now();
    return store.transaction(() => {
      const row = store.db.prepare(`SELECT scope_digest,expires_at,status FROM workbench_public_topic_search_owner_scopes
        WHERE approval_id=?`).get(request.approvalId);
      if (!row || row.status !== 'active' || row.scope_digest !== request.expectedScopeDigest || row.expires_at <= revokedAt) {
        return { revoked: false };
      }
      const changed = store.db.prepare(`UPDATE workbench_public_topic_search_owner_scopes
        SET status='revoked',updated_at=?,revoked_at=? WHERE approval_id=? AND status='active' AND scope_digest=? AND expires_at>?`)
        .run(revokedAt, revokedAt, request.approvalId, request.expectedScopeDigest, revokedAt);
      if (Number(changed.changes) !== 1) return { revoked: false };
      store.db.prepare(`INSERT INTO workbench_public_topic_search_owner_audit
        (event_id,approval_id,action,scope_digest,created_at) VALUES(?,?,'revoked',?,?)`)
        .run(randomUUID(), request.approvalId, request.expectedScopeDigest, revokedAt);
      return { revoked: true, approvalId: request.approvalId };
    });
  }

  function list() {
    owner();
    const hasConsumption = Boolean(store.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table'
      AND name='workbench_public_topic_search_approvals'`).get());
    const rows = store.db.prepare(`SELECT approval_id,topic,scope_json,scope_digest,status,created_at,updated_at,
      revoked_at,replacement_approval_id FROM workbench_public_topic_search_owner_scopes ORDER BY created_at DESC,approval_id`).all();
    return rows.map((row) => {
      const scope = JSON.parse(row.scope_json);
      const consumed = hasConsumption
        ? store.db.prepare('SELECT consumed_at FROM workbench_public_topic_search_approvals WHERE approval_id=?').get(row.approval_id) ?? null
        : null;
      return {
        approvalId: row.approval_id, topic: row.topic, providerId: scope.providerId,
        allowedHosts: [...scope.allowedHosts], expiresAt: scope.expiresAt, status: row.status === 'active' && row.scope_json && scope.expiresAt <= now() ? 'expired' : row.status,
        scopeDigest: row.scope_digest, createdAt: row.created_at, updatedAt: row.updated_at,
        revokedAt: row.revoked_at, replacementApprovalId: row.replacement_approval_id,
        consumed: Boolean(consumed), consumedAt: consumed?.consumed_at ?? null,
      };
    });
  }

  function get(approvalId) {
    owner();
    return list().find((entry) => entry.approvalId === approvalId) ?? null;
  }

  function readApprovedScope(selector) {
    const value = readRecord(selector, ['topic', 'approvalId']);
    if (!value || Reflect.ownKeys(value).length !== 1
      || (typeof value.topic !== 'string' && typeof value.approvalId !== 'string')
      || (value.topic !== undefined && (!value.topic.trim() || value.topic.trim().length > 120))
      || (value.approvalId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u.test(value.approvalId))) return null;
    const row = value.approvalId
      ? store.db.prepare(`SELECT scope_json,scope_digest,status FROM workbench_public_topic_search_owner_scopes
        WHERE approval_id=?`).get(value.approvalId)
      : store.db.prepare(`SELECT scope_json,scope_digest,status FROM workbench_public_topic_search_owner_scopes
        WHERE topic=? AND status='active' AND expires_at>?`).get(value.topic, now());
    if (!row || row.status !== 'active') return null;
    let scope;
    try { scope = JSON.parse(row.scope_json); } catch { return null; }
    if (!validPersistedScope(scope, row.scope_digest, now)
      || (value.approvalId && scope.approvalId !== value.approvalId)
      || (value.topic && scope.topic !== value.topic)) return null;
    return {
      approvalId: scope.approvalId,
      topic: scope.topic,
      providerId: scope.providerId,
      allowedHosts: [...scope.allowedHosts],
      expiresAt: scope.expiresAt,
      inputClass: scope.inputClass,
      networkAuthorization: { ...scope.networkAuthorization },
      feeAuthorization: { ...scope.feeAuthorization },
    };
  }

  return Object.freeze({ preview, issue, revoke, get, list, readApprovedScope });
}
