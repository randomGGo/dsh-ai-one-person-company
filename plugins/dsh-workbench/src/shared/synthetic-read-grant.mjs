export const SYNTHETIC_READ_TTL_MS = 5 * 60 * 1000;
export const SYNTHETIC_READ_PROJECT = Object.freeze({ id: 'synthetic-read-project-1', name: '合成资料项目' });
export const SYNTHETIC_READ_RESOURCES = Object.freeze([
  Object.freeze({ id: 'synthetic-read-file-1', name: '项目说明样例.md', sensitivity: '低敏合成样例' }),
  Object.freeze({ id: 'synthetic-read-file-2', name: '阶段记录样例.md', sensitivity: '低敏合成样例' }),
]);
export const SYNTHETIC_READ_CONTENTS = Object.freeze({
  'synthetic-read-file-1': '# 合成项目说明\n\n这是程序内置的虚构样例，只用于验证单项目、逐文件、限时只读授权流程。\n\n样例不会读写磁盘，不对应任何真实项目或档案。\n',
  'synthetic-read-file-2': '# 合成阶段记录\n\n阶段：仅供只读流程演示\n记录：没有引用真实项目或档案内容。\n',
});
export const SYNTHETIC_READ_CONTENT_SHA256 = Object.freeze({
  'synthetic-read-file-1': '84c32bae0c9e5428d52ad811332d2f79bd52dfee82db135fd49406d12fdf70e0',
  'synthetic-read-file-2': 'de317c6da7828db5f2bc079f5892da911d99c0223a23a7c9767153f96811966e',
});
const RESOURCE_IDS = SYNTHETIC_READ_RESOURCES.map(({ id }) => id);

const assertKeys = (input, expected) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).length !== expected.length
    || Object.keys(input).some((key) => !expected.includes(key))) throw new Error('invalid-synthetic-read-input');
};

const resourceMetadata = () => SYNTHETIC_READ_RESOURCES.map((resource) => ({ ...resource, sha256: SYNTHETIC_READ_CONTENT_SHA256[resource.id] }));

export class SyntheticReadBroker {
  constructor({ now = () => Date.now(), monotonicNow = () => globalThis.performance.now(), createId = () => globalThis.crypto.randomUUID() } = {}) {
    this.now = now;
    this.monotonicNow = monotonicNow;
    this.createId = createId;
    this.current = null;
    this.closed = false;
  }

  getMetadata() {
    this.#assertOpen();
    const grant = this.current;
    return {
      project: { ...SYNTHETIC_READ_PROJECT },
      resources: resourceMetadata(),
      grant: grant ? this.#grantMetadata(grant) : null,
    };
  }

  issue(input = {}) {
    this.#assertOpen();
    assertKeys(input, ['resourceIds']);
    if (!Array.isArray(input.resourceIds) || input.resourceIds.length < 1 || input.resourceIds.length > RESOURCE_IDS.length
      || new Set(input.resourceIds).size !== input.resourceIds.length
      || Array.from(input.resourceIds).some((id) => !RESOURCE_IDS.includes(id))) throw new Error('synthetic-read-resource-not-whitelisted');
    const previous = this.current;
    const issuedMs = this.now();
    const expiresAtMono = this.monotonicNow() + SYNTHETIC_READ_TTL_MS;
    const grant = {
      grantId: this.createId(),
      status: 'active',
      projectId: SYNTHETIC_READ_PROJECT.id,
      resourceIds: RESOURCE_IDS.filter((id) => input.resourceIds.includes(id)),
      actions: ['read'],
      issuedAt: new Date(issuedMs).toISOString(),
      expiresAt: new Date(issuedMs + SYNTHETIC_READ_TTL_MS).toISOString(),
      expiresAtMono,
      revokedAt: null,
      controller: null,
      expiryTimer: null,
    };
    this.current = grant;
    if (previous?.status === 'active') {
      previous.status = 'stale';
      this.#abortGrant(previous, 'synthetic-read-grant-stale');
    }
    return this.#grantMetadata(grant);
  }

  read(input) {
    const grant = this.#authorizeRead(input);
    const content = SYNTHETIC_READ_CONTENTS[input.resourceId];
    return {
      grantId: grant.grantId,
      projectId: SYNTHETIC_READ_PROJECT.id,
      resourceId: input.resourceId,
      content,
      contentSha256: SYNTHETIC_READ_CONTENT_SHA256[input.resourceId],
      readAt: new Date(this.now()).toISOString(),
    };
  }

  readSignal(input) {
    const grant = this.#authorizeRead(input);
    if (!grant.controller) grant.controller = new AbortController();
    this.#scheduleExpiry(grant);
    return grant.controller.signal;
  }
  revoke(input) {
    this.#assertOpen();
    assertKeys(input, ['grantId']);
    const grant = this.current;
    if (!grant || input.grantId !== grant.grantId) throw new Error('synthetic-read-grant-stale');
    this.#expire(grant);
    if (grant.status !== 'revoked') {
      grant.status = 'revoked';
      grant.revokedAt = new Date(this.now()).toISOString();
      this.#abortGrant(grant, 'synthetic-read-grant-revoked');
    }
    return this.#grantMetadata(grant);
  }

  close() {
    if (this.closed) return;
    const grant = this.current;
    this.closed = true;
    this.current = null;
    if (grant) {
      grant.status = 'session-expired';
      this.#abortGrant(grant, 'synthetic-read-session-expired');
    }
  }

  #authorizeRead(input) {
    this.#assertOpen();
    assertKeys(input, ['grantId', 'projectId', 'resourceId', 'action']);
    const grant = this.#requireActive(input.grantId);
    if (input.projectId !== grant.projectId || input.projectId !== SYNTHETIC_READ_PROJECT.id
      || !RESOURCE_IDS.includes(input.resourceId) || !grant.resourceIds.includes(input.resourceId)
      || input.action !== 'read' || !grant.actions.includes(input.action)) throw new Error('synthetic-read-scope-denied');
    return grant;
  }

  #assertOpen() {
    if (this.closed) throw new Error('synthetic-read-session-expired');
  }

  #requireActive(grantId) {
    const grant = this.current;
    if (!grant || grantId !== grant.grantId) throw new Error('synthetic-read-grant-stale');
    this.#expire(grant);
    if (grant.status === 'expired') throw new Error('synthetic-read-grant-expired');
    if (grant.status === 'revoked') throw new Error('synthetic-read-grant-revoked');
    if (grant.status !== 'active') throw new Error('synthetic-read-grant-stale');
    return grant;
  }

  #expire(grant) {
    if (grant.status === 'active' && this.monotonicNow() >= grant.expiresAtMono) {
      grant.status = 'expired';
      this.#abortGrant(grant, 'synthetic-read-grant-expired');
    }
  }

  #scheduleExpiry(grant) {
    if (grant.status !== 'active' || grant.expiryTimer) return;
    const delay = Math.max(1, Math.ceil(grant.expiresAtMono - this.monotonicNow()));
    grant.expiryTimer = setTimeout(() => {
      grant.expiryTimer = null;
      this.#expire(grant);
      this.#scheduleExpiry(grant);
    }, delay);
    grant.expiryTimer.unref?.();
  }
  #abortGrant(grant, code) {
    if (grant.expiryTimer) clearTimeout(grant.expiryTimer);
    grant.expiryTimer = null;
    if (grant.controller && !grant.controller.signal.aborted) grant.controller.abort(new Error(code));
  }

  #grantMetadata(grant) {
    this.#expire(grant);
    const remainingMs = grant.status === 'active' ? Math.max(0, Math.ceil(grant.expiresAtMono - this.monotonicNow())) : 0;
    return {
      grantId: grant.grantId,
      status: grant.status,
      projectId: grant.projectId,
      resourceIds: [...grant.resourceIds],
      actions: [...grant.actions],
      issuedAt: grant.issuedAt,
      expiresAt: grant.expiresAt,
      remainingMs,
      revokedAt: grant.revokedAt,
    };
  }
}
