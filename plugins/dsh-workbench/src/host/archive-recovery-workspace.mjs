import { createHash } from 'node:crypto';
import { RECOVERY_SCOPES } from '../../../../src/shared/recovery-types.ts';
import { RecoveryService, readManifestSnapshot } from '../../../../src/main/recovery/recovery-service.ts';
import { WorkbenchRecoveryAdapter } from './recovery/workbench-recovery-adapter.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const COVERAGE = new Set(RECOVERY_SCOPES);
const INTERVAL_MS = 10_000;

function selectedScopes(scopes) {
  if (!Array.isArray(scopes) || !scopes.length || scopes.some(item => !COVERAGE.has(item))) throw new Error('archive-recovery-scope-invalid');
  return [...new Set(scopes)].sort();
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

  async function readState(binding, exposePolicy = true) {
    const saved = policy(binding.bindingId);
    let snapshot = null;
    let error = null;
    try { snapshot = await manifest(binding.root); }
    catch (reason) { error = reason.code === 'incompatible' ? 'incompatible' : 'invalid'; }
    const data = snapshot?.manifest;
    return { bindingId: binding.bindingId, autoUpdate: exposePolicy && saved?.enabled === 1,
      pending: saved?.last_status === 'pending', enabledScopes: saved ? JSON.parse(saved.scopes_json) : [],
      error, manifest: data ? { archiveId: data.archiveId, generatedAt: data.generatedAt,
        coverage: data.coverage, count: data.records.length, fingerprint: snapshot.digest } : null };
  }

  async function saveManifest(binding, scopes) {
    const before = await records.listRecords(scopes);
    const previous = await manifest(binding.root).catch(error => {
      if (error?.code === 'incompatible') throw error;
      return null;
    });
    const archivedId = previous?.manifest.archiveId || binding.bindingId;
    const result = await service.backup(binding.root, archivedId, scopes, {
      expectedDigest: previous?.digest ?? null,
      verifyBinding: async () => {
        const current = await requireBinding(binding.bindingId);
        return current.root === binding.root;
      },
    });
    const verified = await manifest(binding.root);
    if (!verified) throw new Error('archive-recovery-backup-unverified');
    store.db.prepare(`UPDATE workbench_archive_recovery_policy
      SET data_digest=?,manifest_digest=?,last_backup_at=?,last_status='saved' WHERE binding_id=?`)
      .run(digest(before), verified.digest, result.generatedAt, binding.bindingId);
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
          const currentDigest = digest(await records.listRecords(scopes));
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
    async readArchiveRecoveryConflict({ bindingId, fingerprint, type, id } = {}) {
      requireOwner();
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
          conflicts: summary.conflicts.map(({ type, id, updatedAt, reason }) => ({ type, id, updatedAt, reason })) };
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
