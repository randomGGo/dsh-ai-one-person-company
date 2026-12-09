import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { RECOVERY_SCOPES } from '../../../../src/shared/recovery-types.ts';
import { openTrustedFile } from '../../../../src/main/archive/resource-access.ts';
import { RecoveryService, readManifestSnapshot, writeManifest } from '../../../../src/main/recovery/recovery-service.ts';
import { WorkbenchRecoveryAdapter } from './recovery/workbench-recovery-adapter.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const backupDigest = (records, conflicts) => digest(conflicts.length ? { records, pendingConflicts: conflicts } : records);
const COVERAGE = new Set(RECOVERY_SCOPES);
const INTERVAL_MS = 10_000;
const ATTACHMENT_DIR = '工作台手动备份附件';
const ATTACHMENT_LIMIT = 100;
const ATTACHMENT_MAX_BYTES = 1024 * 1024 * 1024;
const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;

function attachmentPath(name) {
  if (typeof name !== 'string' || name.length > 180 || name === '.' || name === '..'
    || /[\\/:*?"<>|\0\x00-\x1f]/.test(name) || /[ .]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
    || !/\.(zip|mp4)$/i.test(name)) throw new Error('archive-recovery-attachment-name-invalid');
  return `${ATTACHMENT_DIR}/${name}`;
}

function normalizedAttachmentPath(relativePath) {
  if (typeof relativePath !== 'string') throw new Error('archive-recovery-attachment-path-invalid');
  const name = relativePath.split('/').at(-1);
  const normalized = attachmentPath(name);
  if (relativePath !== normalized) throw new Error('archive-recovery-attachment-path-invalid');
  return normalized;
}

async function attachmentDirectory(root) {
  const directory = path.join(root, ATTACHMENT_DIR);
  try {
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return { directory, unavailable: true };
    if (path.resolve(await fs.realpath(directory)) !== path.resolve(directory)) return { directory, unavailable: true };
    return { directory, unavailable: false };
  } catch (error) {
    if (error?.code === 'ENOENT') return { directory, unavailable: false };
    return { directory, unavailable: true };
  }
}

async function hashRegisteredAttachment(root, relativePath, checkBinding) {
  normalizedAttachmentPath(relativePath);
  if (await checkBinding() !== true) throw new Error('archive-recovery-binding-changed');
  const parent = path.join(root, ATTACHMENT_DIR);
  const parentInfo = await fs.lstat(parent, { bigint: true });
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || path.resolve(await fs.realpath(parent)) !== path.resolve(parent)) {
    throw new Error('archive-recovery-attachment-directory-invalid');
  }
  const opened = await openTrustedFile(root, relativePath, { maxBytes: ATTACHMENT_MAX_BYTES, allowExtensions: new Set(['.zip', '.mp4']) });
  try {
    if (opened.realRelPath !== relativePath || opened.identity.nlink !== 1n || opened.size <= 0) throw new Error('archive-recovery-attachment-file-invalid');
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(ATTACHMENT_CHUNK_BYTES);
    let offset = 0;
    while (offset < opened.size) {
      const { bytesRead } = await opened.handle.read(buffer, 0, Math.min(buffer.length, opened.size - offset), offset);
      if (!bytesRead) throw new Error('archive-recovery-attachment-changed');
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const after = await opened.handle.stat({ bigint: true });
    const currentPath = path.join(root, ...relativePath.split('/'));
    const pathInfo = await fs.lstat(currentPath, { bigint: true });
    const realPath = await fs.realpath(currentPath);
    const parentAfter = await fs.lstat(parent, { bigint: true });
    if (offset !== opened.size || after.size !== BigInt(opened.size) || Number(after.mtimeMs) !== opened.mtimeMs
      || after.dev !== opened.identity.dev || after.ino !== opened.identity.ino || after.nlink !== 1n
      || !pathInfo.isFile() || pathInfo.isSymbolicLink() || pathInfo.nlink !== 1n || pathInfo.dev !== opened.identity.dev || pathInfo.ino !== opened.identity.ino
      || !parentAfter.isDirectory() || parentAfter.isSymbolicLink() || parentAfter.dev !== parentInfo.dev || parentAfter.ino !== parentInfo.ino
      || path.resolve(realPath) !== path.resolve(opened.realPath) || await checkBinding() !== true) {
      throw new Error('archive-recovery-attachment-changed');
    }
    return { digest: hash.digest('hex'), sizeBytes: opened.size };
  } finally { await opened.handle.close(); }
}

function selectedScopes(scopes) {
  if (!Array.isArray(scopes) || !scopes.length || scopes.some(item => !COVERAGE.has(item))) throw new Error('archive-recovery-scope-invalid');
  return [...new Set(scopes)].sort();
}

function manifestAttachments(manifest) {
  if (manifest.attachments === undefined) return [];
  if (!Array.isArray(manifest.attachments) || manifest.attachments.length > ATTACHMENT_LIMIT) throw new Error('archive-recovery-attachment-metadata-invalid');
  const seen = new Set();
  return manifest.attachments.map(item => {
    if (!item || typeof item !== 'object' || typeof item.relativePath !== 'string' || typeof item.digest !== 'string'
      || !/^[a-f0-9]{64}$/.test(item.digest) || !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes <= 0 || item.sizeBytes > ATTACHMENT_MAX_BYTES) {
      throw new Error('archive-recovery-attachment-metadata-invalid');
    }
    const relativePath = normalizedAttachmentPath(item.relativePath);
    if (seen.has(relativePath)) throw new Error('archive-recovery-attachment-metadata-invalid');
    seen.add(relativePath);
    const displayName = relativePath.slice(ATTACHMENT_DIR.length + 1);
    return { ...item, relativePath, displayName };
  });
}

export function createArchiveRecoveryWorkspace({ store, archiveWorkspace, requireOwner, autoUpdate = true, canWriteAutomatically = () => true }) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_archive_recovery_policy (
    binding_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    scopes_json TEXT NOT NULL,
    data_digest TEXT,
    manifest_digest TEXT,
    last_backup_at TEXT,
    last_status TEXT NOT NULL
  ) STRICT`);
  const records = new WorkbenchRecoveryAdapter(store, { archiveWorkspace: {
    getArchiveLocation: () => archiveWorkspace.getArchiveLocation(),
    readArchiveDocument: (...args) => archiveWorkspace.readArchiveDocument(...args),
    ...(typeof archiveWorkspace.verifyArchiveRecoveryFileDigest === 'function'
      ? { verifyArchiveRecoveryFileDigest: (...args) => archiveWorkspace.verifyArchiveRecoveryFileDigest(...args) } : {}),
    saveCardArchiveLink: (...args) => archiveWorkspace.saveRestoredCardArchiveLinkInMutation(...args),
  } });
  const service = new RecoveryService(records);
  let timer = null;
  let automatic = null;
  let closing = false;

  const policy = id => store.db.prepare('SELECT * FROM workbench_archive_recovery_policy WHERE binding_id=?').get(id);
  const manifest = async root => {
    try { return await readManifestSnapshot(root); }
    catch (error) { if (error?.code === 'not-found') return null; throw error; }
  };
  const requireBinding = async (expectedBindingId) => {
    if (typeof expectedBindingId !== 'string' || !expectedBindingId || expectedBindingId.length > 150) throw new Error('archive-recovery-binding-changed');
    const binding = await archiveWorkspace.getArchiveLocation();
    if (!binding?.root || !binding.bindingId || binding.identityValid !== true) throw new Error('archive-recovery-location-unavailable');
    if (expectedBindingId && expectedBindingId !== binding.bindingId) throw new Error('archive-recovery-binding-changed');
    return binding;
  };

  const checkBinding = async binding => {
    const current = await requireBinding(binding.bindingId);
    return current.root === binding.root;
  };

  async function attachmentState(binding, data) {
    const listing = await attachmentDirectory(binding.root);
    let registered = [];
    try { registered = data ? manifestAttachments(data) : []; }
    catch { return { directory: listing.directory, directoryUnavailable: listing.unavailable, attachments: [{ status: 'metadata-invalid' }] }; }
    const attachments = [];
    for (const item of registered) attachments.push({ relativePath: item.relativePath, displayName: item.displayName,
      sizeBytes: item.sizeBytes, digest: item.digest, status: 'pending' });
    return { directory: listing.directory, directoryUnavailable: listing.unavailable, attachments };
  }

  async function readState(binding, exposePolicy = true) {
    const saved = policy(binding.bindingId);
    let snapshot = null;
    let error = null;
    try { snapshot = await manifest(binding.root); }
    catch (reason) { error = reason.code === 'incompatible' ? 'incompatible' : 'invalid'; }
    const data = snapshot?.manifest;
    const attachments = await attachmentState(binding, data);
    return { bindingId: binding.bindingId, autoUpdate: exposePolicy && saved?.enabled === 1,
      pending: saved?.last_status === 'pending', enabledScopes: saved ? JSON.parse(saved.scopes_json) : [],
      error, manifest: data ? { archiveId: data.archiveId, generatedAt: data.generatedAt,
        coverage: data.coverage, count: data.records.length, fingerprint: snapshot.digest } : null, attachments };
  }

  async function saveManifest(binding, scopes) {
    const before = await records.listRecords(scopes);
    const localConflicts = records.exportRecoveryConflicts(binding.bindingId, scopes);
    const previous = await manifest(binding.root).catch(error => {
      if (error?.code === 'incompatible') throw error;
      return null;
    });
    const archivedId = previous?.manifest.archiveId || binding.bindingId;
    const pendingConflicts = previous?.manifest.pendingConflicts
      ? records.exportRecoveryConflicts(binding.bindingId, scopes, previous.manifest.pendingConflicts) : localConflicts;
    const result = await service.backup(binding.root, archivedId, scopes, {
      expectedDigest: previous?.digest ?? null,
      attachments: previous?.manifest.attachments,
      ...(pendingConflicts.length ? { pendingConflicts } : {}),
      verifyBinding: async () => {
        const current = await requireBinding(binding.bindingId);
        return current.root === binding.root;
      },
    });
    const verified = await manifest(binding.root);
    if (!verified) throw new Error('archive-recovery-backup-unverified');
    store.db.prepare(`UPDATE workbench_archive_recovery_policy
      SET data_digest=?,manifest_digest=?,last_backup_at=?,last_status='saved' WHERE binding_id=?`)
      .run(backupDigest(before, localConflicts), verified.digest, result.generatedAt, binding.bindingId);
    return readState(binding);
  }

  function schedule() {
    if (!autoUpdate || closing || timer || !store.db.prepare('SELECT 1 FROM workbench_archive_recovery_policy WHERE enabled=1 LIMIT 1').get()) return;
    timer = setTimeout(() => {
      timer = null;
      if (!canWriteAutomatically()) return schedule();
      automatic = archiveWorkspace.withArchiveMutation(async () => {
        if (!canWriteAutomatically()) return;
        const location = await archiveWorkspace.getArchiveLocation();
        const saved = location.bindingId && policy(location.bindingId);
        if (!saved || saved.enabled !== 1) return;
        try {
          if (!location.identityValid || !location.root) throw new Error('archive-recovery-location-unavailable');
          const scopes = JSON.parse(saved.scopes_json);
          const currentDigest = backupDigest(await records.listRecords(scopes), records.exportRecoveryConflicts(location.bindingId, scopes));
          if (currentDigest === saved.data_digest && saved.last_status === 'saved') return;
          const existing = await manifest(location.root);
          if (existing && existing.digest !== saved.manifest_digest) throw new Error('archive-recovery-manifest-changed');
          await saveManifest(location, scopes);
        } catch {
          store.db.prepare("UPDATE workbench_archive_recovery_policy SET last_status='pending' WHERE binding_id=? AND last_status<>'pending'").run(location.bindingId);
        }
      });
      void automatic.catch(() => {}).finally(() => { automatic = null; schedule(); });
    }, INTERVAL_MS);
    timer.unref?.();
  }

  const actions = {
    async getArchiveRecoveryState({ bindingId } = {}) {
      requireOwner();
      return readState(await requireBinding(bindingId));
    },
    async backupArchiveRecovery({ bindingId, scopes, fingerprint = null } = {}) {
      requireOwner();
      return archiveWorkspace.withArchiveMutation(async () => {
        const binding = await requireBinding(bindingId);
        const state = await readState(binding);
        if (state.error || (state.manifest?.fingerprint ?? null) !== fingerprint) throw new Error('archive-recovery-manifest-changed');
        return saveManifest(binding, selectedScopes(scopes));
      });
    },
    async registerArchiveRecoveryAttachment({ bindingId, relativePath, fingerprint } = {}) {
      requireOwner();
      return archiveWorkspace.withArchiveMutation(async () => {
        const binding = await requireBinding(bindingId);
        const before = await manifest(binding.root);
        if (!before) throw new Error('archive-recovery-manifest-changed');
        const attachments = manifestAttachments(before.manifest);
        const normalized = normalizedAttachmentPath(relativePath);
        const existing = attachments.find(item => item.relativePath === normalized);
        if (before.digest !== fingerprint && !existing) throw new Error('archive-recovery-manifest-changed');
        const actual = await hashRegisteredAttachment(binding.root, normalized, () => checkBinding(binding));
        if (existing) {
          if (existing.digest === actual.digest && existing.sizeBytes === actual.sizeBytes) return readState(binding);
          if (before.digest !== fingerprint) throw new Error('archive-recovery-manifest-changed');
          throw new Error('archive-recovery-attachment-already-registered');
        }
        if (attachments.length >= ATTACHMENT_LIMIT) throw new Error('archive-recovery-attachment-limit');
        const nextAttachments = [...attachments, { relativePath: normalized, displayName: normalized.slice(ATTACHMENT_DIR.length + 1), digest: actual.digest,
          sizeBytes: actual.sizeBytes, registeredAt: new Date().toISOString() }];
        const current = await manifest(binding.root);
        if (current?.digest !== before.digest || !await checkBinding(binding)) throw new Error('archive-recovery-manifest-changed');
        const next = { ...before.manifest, attachments: nextAttachments };
        await writeManifest(binding.root, next, { expectedDigest: before.digest, verifyBinding: () => checkBinding(binding) });
        const verified = await manifest(binding.root);
        if (!verified || verified.manifest.attachments?.length !== nextAttachments.length) throw new Error('archive-recovery-attachment-write-unverified');
        store.db.prepare(`UPDATE workbench_archive_recovery_policy SET manifest_digest=?,last_backup_at=?,last_status='saved' WHERE binding_id=?`)
          .run(verified.digest, new Date().toISOString(), binding.bindingId);
        return readState(binding);
      });
    },
    async verifyArchiveRecoveryAttachment({ bindingId, relativePath, fingerprint } = {}) {
      requireOwner();
      const binding = await requireBinding(bindingId);
      const snapshot = await manifest(binding.root);
      if (!snapshot || snapshot.digest !== fingerprint) throw new Error('archive-recovery-manifest-changed');
      const normalized = normalizedAttachmentPath(relativePath);
      const registered = manifestAttachments(snapshot.manifest).find(item => item.relativePath === normalized);
      if (!registered) throw new Error('archive-recovery-attachment-not-registered');
      let status = 'unavailable';
      try {
        const actual = await hashRegisteredAttachment(binding.root, normalized, () => checkBinding(binding));
        status = actual.digest === registered.digest && actual.sizeBytes === registered.sizeBytes ? 'matched' : 'changed';
      } catch (error) {
        status = error?.code === 'not-indexed' || error?.code === 'ENOENT' || /已不存在|does not exist/i.test(error?.message ?? '') ? 'missing' : 'unavailable';
      }
      const current = await manifest(binding.root);
      if (current?.digest !== snapshot.digest || !await checkBinding(binding)) throw new Error('archive-recovery-manifest-changed');
      return { relativePath: normalized, status, checkedAt: new Date().toISOString(), fingerprint };
    },
    async unregisterArchiveRecoveryAttachment({ bindingId, relativePath, fingerprint } = {}) {
      requireOwner();
      return archiveWorkspace.withArchiveMutation(async () => {
        const binding = await requireBinding(bindingId);
        const before = await manifest(binding.root);
        if (!before || before.digest !== fingerprint) throw new Error('archive-recovery-manifest-changed');
        const normalized = normalizedAttachmentPath(relativePath);
        const attachments = manifestAttachments(before.manifest);
        const nextAttachments = attachments.filter(item => item.relativePath !== normalized);
        if (nextAttachments.length === attachments.length) return readState(binding);
        if (!await checkBinding(binding)) throw new Error('archive-recovery-binding-changed');
        await writeManifest(binding.root, { ...before.manifest, attachments: nextAttachments }, {
          expectedDigest: before.digest, verifyBinding: () => checkBinding(binding),
        });
        const verified = await manifest(binding.root);
        if (!verified) throw new Error('archive-recovery-attachment-write-unverified');
        store.db.prepare(`UPDATE workbench_archive_recovery_policy SET manifest_digest=?,last_backup_at=?,last_status='saved' WHERE binding_id=?`)
          .run(verified.digest, new Date().toISOString(), binding.bindingId);
        return readState(binding);
      });
    },
    async setArchiveRecoveryAutoUpdate({ bindingId, enabled, scopes = [], fingerprint = null } = {}) {
      requireOwner();
      if (typeof enabled !== 'boolean') throw new Error('archive-recovery-policy-invalid');
      return archiveWorkspace.withArchiveMutation(async () => {
        const binding = await requireBinding(bindingId);
        const state = await readState(binding);
        if (enabled && (!autoUpdate || state.error || (state.manifest?.fingerprint ?? null) !== fingerprint)) {
          throw new Error('archive-recovery-manifest-changed');
        }
        const coverage = enabled ? selectedScopes(scopes) : state.enabledScopes;
        store.db.prepare(`INSERT INTO workbench_archive_recovery_policy(binding_id,enabled,scopes_json,manifest_digest,last_status)
          VALUES(?,?,?,?,'idle') ON CONFLICT(binding_id) DO UPDATE SET enabled=excluded.enabled,scopes_json=excluded.scopes_json,
          manifest_digest=excluded.manifest_digest,last_status='idle'`).run(binding.bindingId, Number(enabled), JSON.stringify(coverage), fingerprint);
        schedule();
        return readState(binding);
      });
    },
    async readArchiveRecoveryConflict({ bindingId, fingerprint, type, id, conflictId } = {}) {
      requireOwner();
      if (conflictId !== undefined) {
        const binding = await requireBinding(bindingId);
        return records.readSavedRecoveryConflict(binding.bindingId, conflictId);
      }
      if (typeof fingerprint !== 'string' || typeof type !== 'string' || typeof id !== 'string' || type.length > 100 || id.length > 500) {
        throw new Error('archive-recovery-conflict-invalid');
      }
      const binding = await requireBinding(bindingId);
      const source = await manifest(binding.root);
      if (source?.digest !== fingerprint) throw new Error('archive-recovery-manifest-changed');
      const matching = source.manifest.records.filter(record => record.type === type && record.id === id);
      return { preview: JSON.stringify(matching, null, 2).slice(0, 12_000) };
    },
    async listArchiveRecoveryEvidence({ bindingId } = {}) {
      requireOwner();
      const binding = await requireBinding(bindingId);
      return records.listRecoveryEvidence(binding.bindingId);
    },
    async readArchiveRecoveryEvidenceTask({ bindingId, taskId, sourceBindingId, sourceManifestDigest } = {}) {
      requireOwner();
      const binding = await requireBinding(bindingId);
      return records.readRecoveryTaskEvidence(binding.bindingId, { taskId, sourceBindingId, sourceManifestDigest });
    },
    async prepareArchiveRecoveryTaskContinuation(input = {}) {
      requireOwner();
      const fields = ['bindingId','taskId','sourceBindingId','sourceManifestDigest','expectedEvidenceDigest','sourceStoppedConfirmed'];
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
        throw new Error('recovery-task-continuation-input-invalid');
      }
      return archiveWorkspace.withArchiveMutation(async () => {
        const binding = await requireBinding(input.bindingId);
        return records.prepareArchiveRecoveryTaskContinuation({ ...input, recoveredIntoBindingId: binding.bindingId });
      });
    },
    async reviewArchiveRecoveryTaskEvidence(input = {}) {
      requireOwner();
      const fields = ['bindingId','sourceBindingId','sourceManifestDigest','taskId','expectedEvidenceDigest','decision','reason','confirmed'];
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
        throw new Error('recovery-task-review-input-invalid');
      }
      return archiveWorkspace.withArchiveMutation(async () => {
        const binding = await requireBinding(input.bindingId);
        return records.recordRecoveryTaskReview({ ...input, recoveredIntoBindingId: binding.bindingId, phase: 'review' });
      });
    },
    async decideArchiveRecoveryTaskEvidence(input = {}) {
      requireOwner();
      const fields = ['bindingId','sourceBindingId','sourceManifestDigest','taskId','expectedEvidenceDigest','decision','reason','confirmed'];
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
        throw new Error('recovery-task-review-input-invalid');
      }
      return archiveWorkspace.withArchiveMutation(async () => {
        const binding = await requireBinding(input.bindingId);
        return records.recordRecoveryTaskReview({ ...input, recoveredIntoBindingId: binding.bindingId, phase: 'owner' });
      });
    },
    async restoreArchiveRecovery({ bindingId, mode, scopes, fingerprint, confirmed } = {}) {
      requireOwner();
      if (!['incremental', 'overwrite'].includes(mode) || confirmed !== true || typeof fingerprint !== 'string') {
        throw new Error('archive-recovery-confirmation-required');
      }
      return archiveWorkspace.withArchiveMutation(async () => {
        const binding = await requireBinding(bindingId);
        const state = await readState(binding, false);
        if (state.manifest?.fingerprint !== fingerprint) throw new Error('archive-recovery-manifest-changed');
        if (store.db.prepare(`SELECT 1 FROM workbench_handoffs WHERE execution_status IN ('starting','running')
          UNION ALL SELECT 1 FROM workbench_execution_queue WHERE state IN ('queued','claimed') LIMIT 1`).get()) {
          throw new Error('archive-recovery-active-tasks');
        }
        const summary = await service.restore(binding.root, mode, selectedScopes(scopes), confirmed, fingerprint, { archiveBindingId: binding.bindingId });
        return { ...summary, fingerprint,
          conflicts: records.rememberRecoveryConflicts(binding.bindingId, fingerprint, summary.conflicts) };
      });
    },
  };
  schedule();
  return {
    actions,
    isWriting: () => automatic !== null,
    async close() {
      closing = true;
      clearTimeout(timer);
      await automatic?.catch(() => {});
    },
  };
}
