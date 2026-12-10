import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { LISTED_ONLY_TOP_DIRS, normalizeRelPath } from '../../../../src/main/archive/guard.ts';

const BATCHES = 'workbench_archive_batches';
const MAX_CHANGES = 12;
const MAX_PREVIEW_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_RECOVERY_EXCERPT = 4000;
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const pathKey = relativePath => relativePath.normalize('NFKC').toLowerCase();
const safeReason = error => /^archive-[a-z0-9-]{1,100}$/u.test(error?.message ?? '') ? error.message : 'archive-batch-operation-failed';
const exact = (value, fields) => value && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value))
  && Reflect.ownKeys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

function markdownPath(value) {
  if (typeof value !== 'string' || value.length > 320) throw new Error('archive-batch-path-invalid');
  const relativePath = normalizeRelPath(value);
  const parts = relativePath.split('/');
  if (value !== relativePath || !/\.md$/iu.test(value) || parts.length < 2 || LISTED_ONLY_TOP_DIRS.has(parts[0])
    || parts.some(part => part.startsWith('.') || /[<>:"|?*\x00-\x1f]|[. ]$/u.test(part)
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) throw new Error('archive-batch-path-invalid');
  return relativePath;
}

function normalizeChanges(changes) {
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > MAX_CHANGES) throw new Error('archive-batch-size-invalid');
  const allPaths = new Set();
  const use = value => {
    const relativePath = markdownPath(value);
    const key = pathKey(relativePath);
    if (allPaths.has(key)) throw new Error('archive-batch-path-overlap');
    allPaths.add(key);
    return relativePath;
  };
  let writtenBytes = 0;
  return changes.map(change => {
    if (change?.kind === 'move' && exact(change, ['kind', 'sourcePath', 'targetPath'])) {
      return { kind: 'move', sourcePath: use(change.sourcePath), targetPath: use(change.targetPath) };
    }
    if (change?.kind !== 'write' || !exact(change, ['kind', 'targetPath', 'content']) || typeof change.content !== 'string'
      || !change.content.trim() || change.content.includes('\0')) throw new Error('archive-batch-input-invalid');
    const bytes = Buffer.byteLength(change.content);
    writtenBytes += bytes;
    if (bytes > MAX_FILE_BYTES || writtenBytes > MAX_PREVIEW_BYTES) throw new Error('archive-batch-content-too-large');
    return { kind: 'write', targetPath: use(change.targetPath), content: change.content };
  });
}

function recoveryExcerpt(baseline, proposal) {
  if (baseline.length <= MAX_RECOVERY_EXCERPT && proposal.length <= MAX_RECOVERY_EXCERPT) {
    return { recoveryBefore: baseline, recoveryAfter: proposal };
  }
  let changeStart = 0;
  while (changeStart < baseline.length && changeStart < proposal.length && baseline[changeStart] === proposal[changeStart]) changeStart++;
  const start = Math.max(0, changeStart - 160);
  return { recoveryBefore: baseline.slice(start, start + MAX_RECOVERY_EXCERPT),
    recoveryAfter: proposal.slice(start, start + MAX_RECOVERY_EXCERPT), recoveryExcerptOnly: true };
}

export function createArchiveBatch({ store, archiveWorkspace, writer, schema = 'main', available = process.platform === 'win32', now = Date.now }) {
  if (!['main', 'archive_governance'].includes(schema)) throw new Error('archive-batch-schema-invalid');
  const db = store.db;
  const TABLE = `${schema}.${BATCHES}`;
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    id TEXT PRIMARY KEY, binding_id TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL,
    steps TEXT NOT NULL, error TEXT, started_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ${schema}.workbench_archive_batches_binding ON ${BATCHES}(binding_id, updated_at);`);
  const ownsReferences = db.prepare(`SELECT 1 FROM archive_workspace_card_links WHERE rel_path=? COLLATE NOCASE
    UNION ALL SELECT 1 FROM archive_workspace_card_passages WHERE rel_path=? COLLATE NOCASE AND binding_id=?
    UNION ALL SELECT 1 FROM archive_workspace_card_sources WHERE relative_path=? COLLATE NOCASE AND binding_id=? LIMIT 1`);
  const rowById = db.prepare(`SELECT * FROM ${TABLE} WHERE id=? AND binding_id=?`);
  const notSettled = db.prepare(`SELECT id FROM ${TABLE} WHERE binding_id=? AND status IN ('applying','rolling-back','needs-recovery') LIMIT 1`);
  archiveWorkspace.setBindingChangeGuard(bindingId => {
    if (notSettled.get(bindingId)) throw new Error('archive-batch-recovery-required');
  });
  let active = null;
  let closed = false;

  async function binding(bindingId) {
    const location = await archiveWorkspace.getArchiveLocation();
    if (!location?.identityValid || location.accessDenied || typeof bindingId !== 'string' || !bindingId
      || bindingId !== location.bindingId) throw new Error('archive-batch-binding-changed');
  }

  async function read(relativePath, bindingId) {
    try {
      const doc = await archiveWorkspace.readArchiveDocument(relativePath, null, bindingId);
      return { text: doc.text, digest: sha256(doc.text) };
    } catch (error) {
      if (['ENOENT', 'not-indexed'].includes(error?.code) || error?.cause?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function fileIdentity(relativePath, bindingId) {
    if (typeof archiveWorkspace.getArchiveFileIdentity !== 'function') return null;
    return archiveWorkspace.getArchiveFileIdentity(relativePath, bindingId);
  }

  async function preview({ bindingId, changes }) {
    await binding(bindingId);
    const normalized = normalizeChanges(changes);
    const operations = [];
    const steps = [];
    let totalBytes = 0;
    for (const change of normalized) {
      const { kind, sourcePath, targetPath } = change;
      const operation = { kind, ...(sourcePath ? { sourcePath } : {}), targetPath };
      let sourceIdentity = null;
      operations.push(operation);
      const parent = path.posix.dirname(targetPath);
      const expected = kind === 'move' ? sourcePath : targetPath;
      let doc;
      try {
        doc = await read(expected, bindingId);
      } catch (error) {
        if (error.message.startsWith('archive-binding-')) throw error;
        operation.issue = '无法读取当前文件，请核对位置、权限与文件类型。';
        continue;
      }
      if (!doc) { operation.issue = '找不到原文件。'; continue; }
      if (Buffer.byteLength(doc.text) > MAX_FILE_BYTES) { operation.issue = '原文件超过此批次的单文件大小上限。'; continue; }
      if (kind === 'move') {
        sourceIdentity = await fileIdentity(sourcePath, bindingId);
        let entries;
        try { entries = await archiveWorkspace.listArchiveEntries(parent, bindingId); }
        catch (error) {
          if (error.message !== 'archive-folder-unavailable') throw error;
          operation.issue = '目标文件夹不存在，请先选用已存在的目录。';
          continue;
        }
        const existing = entries.find(entry => pathKey(entry.relativePath) === pathKey(targetPath));
        if (existing) {
          operation.issue = '目标位置已有文件或目录。请为旧档选择新位置，或提交明确审核过的目标正文。';
          if (existing.type === 'markdown' && existing.readAllowed) {
            const target = await read(existing.relativePath, bindingId);
            if (target && Buffer.byteLength(target.text) <= MAX_FILE_BYTES) {
              totalBytes += Buffer.byteLength(target.text) + Buffer.byteLength(doc.text);
              if (totalBytes > MAX_PREVIEW_BYTES) throw new Error('archive-batch-content-too-large');
              Object.assign(operation, { before: target.text, after: doc.text,
                beforeLabel: '目标文件现有正文', afterLabel: '待迁移的旧档原文' });
            }
          }
          continue;
        }
        if (ownsReferences.get(sourcePath, sourcePath, bindingId, sourcePath, bindingId)) {
          operation.issue = '工作台仍引用此文件。请先处理已有引用，再迁移。';
          continue;
        }
        if (path.posix.dirname(sourcePath) !== parent) {
          operation.warning = '文件目录会变化。请先核对指向原文件及文件正文中的相对链接。';
        }
      } else if (doc.text === change.content) {
        operation.issue = '新旧正文一致，无需写回。';
        continue;
      }
      const after = kind === 'move' ? doc.text : change.content;
      totalBytes += Buffer.byteLength(doc.text) + Buffer.byteLength(after);
      if (totalBytes > MAX_PREVIEW_BYTES) throw new Error('archive-batch-content-too-large');
      operation.before = doc.text;
      if (kind === 'write') operation.after = after;
      steps.push({ kind, ...(sourcePath ? { sourcePath } : {}), targetPath,
        baselineDigest: doc.digest, proposalDigest: sha256(after),
        ...(kind === 'move' && sourceIdentity ? { sourceIdentity } : {}),
        ...(kind === 'write' ? { content: after } : {}) });
    }
    await binding(bindingId);
    const digest = sha256(JSON.stringify([bindingId, normalized, operations, steps.map(({ baselineDigest, sourceIdentity }) => [baselineDigest, sourceIdentity ?? null])]));
    return { bindingId, digest, available, canApply: available && steps.length === operations.length, operations, steps };
  }

  const save = row => {
    const updatedAt = new Date(now()).toISOString();
    db.prepare(`UPDATE ${TABLE} SET status=?,steps=?,error=?,updated_at=? WHERE id=? AND binding_id=?`)
      .run(row.status, JSON.stringify(row.steps), row.error ?? null, updatedAt, row.id, row.binding_id);
    row.updated_at = updatedAt;
  };
  const decode = row => ({ ...row, steps: JSON.parse(row.steps) });
  const publicRow = row => ({
    id: row.id, bindingId: row.binding_id, status: row.status, error: row.error,
    startedAt: row.started_at, updatedAt: row.updated_at,
    steps: row.steps.map(({ kind, sourcePath, targetPath, status, reason }) => ({
      kind, ...(sourcePath ? { sourcePath } : {}), targetPath, status, ...(reason ? { reason } : {}),
    })),
  });

  async function recoveryPreview(bindingId, batchId) {
    await binding(bindingId);
    const stored = rowById.get(batchId, bindingId);
    if (!stored || !['applying', 'rolling-back', 'needs-recovery', 'applied', 'restored'].includes(stored.status)) {
      throw new Error('archive-batch-receipt-not-found');
    }
    const row = decode(stored);
    const steps = [];
    for (const step of row.steps) {
      if (step.status === 'waiting' || step.status === 'restored') continue;
      const target = await read(step.targetPath, bindingId);
      const source = step.kind === 'move' ? await read(step.sourcePath, bindingId) : null;
      const targetIdentity = step.kind === 'move' && target ? await fileIdentity(step.targetPath, bindingId) : null;
      const sourceIdentity = step.kind === 'move' && source ? await fileIdentity(step.sourcePath, bindingId) : null;
      const expectedIdentity = step.sourceIdentity;
      const targetIdentityMatches = !expectedIdentity || targetIdentity?.dev === expectedIdentity.dev && targetIdentity?.ino === expectedIdentity.ino;
      const sourceIdentityMatches = !expectedIdentity || sourceIdentity?.dev === expectedIdentity.dev && sourceIdentity?.ino === expectedIdentity.ino;
      const alreadyRestored = step.kind === 'move'
        ? !target && source?.digest === step.baselineDigest && sourceIdentityMatches
        : target?.digest === step.baselineDigest;
      const canRestore = alreadyRestored || (step.kind === 'move'
        ? !source && target?.digest === step.baselineDigest && targetIdentityMatches
        : target?.digest === step.proposalDigest);
      const checkBackup = step.kind === 'write' && !target;
      const display = step.kind === 'write' && typeof step.baselineContent === 'string' && typeof step.proposalContent === 'string'
        ? (typeof step.recoveryBefore === 'string' && typeof step.recoveryAfter === 'string'
          ? { recoveryBefore: step.recoveryBefore, recoveryAfter: step.recoveryAfter, recoveryExcerptOnly: step.recoveryExcerptOnly }
          : recoveryExcerpt(step.baselineContent, step.proposalContent)) : {};
      steps.push({ kind: step.kind, ...(step.sourcePath ? { sourcePath: step.sourcePath } : {}), targetPath: step.targetPath,
        status: alreadyRestored ? 'already-restored' : checkBackup ? 'check-backup' : canRestore ? 'ready' : 'conflict',
        ...(step.kind === 'move' && !expectedIdentity ? { legacyDigestOnly: true } : {}),
        currentDigest: target?.digest ?? null, sourceDigest: source?.digest ?? null,
        ...(typeof display.recoveryAfter === 'string' ? { before: display.recoveryAfter } : {}),
        ...(typeof display.recoveryBefore === 'string' ? { after: display.recoveryBefore } : {}),
        ...(display.recoveryExcerptOnly ? { excerptOnly: true } : {}),
        ...(step.kind === 'write' && typeof step.baselineContent !== 'string' ? { contentUnavailable: true } : {}),
      });
    }
    await binding(bindingId);
    const digest = sha256(JSON.stringify([bindingId, batchId, stored.status,
      row.steps.map(({ status, baselineDigest, proposalDigest, proposalId, sourceIdentity }) => [status, baselineDigest, proposalDigest, proposalId, sourceIdentity ?? null]),
      steps.map(({ currentDigest, sourceDigest, ...step }) => [step, currentDigest, sourceDigest])]));
    return { bindingId, batchId, digest, steps, hasConflicts: steps.some(step => step.status === 'conflict'), canRecover: true };
  }

  async function rollback(row) {
    row.status = 'rolling-back';
    save(row);
    let failure = false;
    for (const step of [...row.steps].reverse()) {
      if (step.status === 'waiting' || step.status === 'restored') continue;
      try {
        await binding(row.binding_id);
        const target = await read(step.targetPath, row.binding_id);
        if (step.kind === 'move') {
          const source = await read(step.sourcePath, row.binding_id);
          const sourceIdentity = source && step.sourceIdentity ? await fileIdentity(step.sourcePath, row.binding_id) : null;
          const targetIdentity = target && step.sourceIdentity ? await fileIdentity(step.targetPath, row.binding_id) : null;
          const identityMatches = (identity) => !step.sourceIdentity
            || identity?.dev === step.sourceIdentity.dev && identity?.ino === step.sourceIdentity.ino;
          if (!source && target?.digest === step.baselineDigest) {
            if (!identityMatches(targetIdentity)) throw new Error('archive-batch-recovery-content-changed');
            await writer.move({ bindingId: row.binding_id, sourcePath: step.targetPath,
              targetPath: step.sourcePath, expectedDigest: step.baselineDigest,
              ...(step.sourceIdentity ? { expectedIdentity: step.sourceIdentity } : {}) });
          } else if (!(!target && source?.digest === step.baselineDigest && identityMatches(sourceIdentity))) {
            throw new Error('archive-batch-recovery-content-changed');
          }
        } else if (target?.digest !== step.baselineDigest) {
          if (target && target.digest !== step.proposalDigest) throw new Error('archive-batch-recovery-content-changed');
          await writer.recover({ bindingId: row.binding_id, relativePath: step.targetPath, proposalId: step.proposalId,
            baselineDigest: step.baselineDigest, proposalDigest: step.proposalDigest });
        }
        step.status = 'restored';
        delete step.reason;
      } catch (error) {
        step.status = 'needs-recovery';
        step.reason = safeReason(error);
        failure = true;
      }
      save(row);
    }
    row.status = failure ? 'needs-recovery' : 'restored';
    save(row);
    return publicRow(row);
  }

  function mutate(operation) {
    if (closed) throw new Error('archive-batch-closed');
    if (!available || typeof writer?.move !== 'function' || typeof writer?.recover !== 'function') throw new Error('archive-batch-platform-unavailable');
    if (active) throw new Error('archive-batch-in-progress');
    active = archiveWorkspace.withArchiveMutation(operation).finally(() => { active = null; });
    return active;
  }

  return Object.freeze({
    hasPending: (bindingId) => Boolean(active || notSettled.get(bindingId)),
    async getState(bindingId) {
      await binding(bindingId);
      const batches = db.prepare(`SELECT * FROM ${TABLE} WHERE binding_id=?
        ORDER BY CASE WHEN status IN ('applying','rolling-back','needs-recovery') THEN 0 ELSE 1 END, updated_at DESC LIMIT 12`).all(bindingId)
        .map(decode).map(row => {
          if (!active && ['applying', 'rolling-back'].includes(row.status)) row.status = 'interrupted';
          return publicRow(row);
        });
      return { bindingId, available, batches };
    },
    async preview(input) {
      if (!exact(input, ['bindingId', 'changes'])) throw new Error('archive-batch-input-invalid');
      const { steps: _steps, ...report } = await preview(input);
      return report;
    },
    async previewRecovery(input) {
      if (!exact(input, ['bindingId', 'batchId']) || typeof input.batchId !== 'string'
        || !/^[a-f0-9-]{36}$/u.test(input.batchId)) throw new Error('archive-batch-input-invalid');
      return recoveryPreview(input.bindingId, input.batchId);
    },
    apply(input) {
      if (!exact(input, ['bindingId', 'changes', 'digest']) || !/^[a-f0-9]{64}$/u.test(input.digest ?? '')) {
        throw new Error('archive-batch-input-invalid');
      }
      return mutate(async () => {
        const plan = await preview(input);
        if (plan.digest !== input.digest || !plan.canApply) throw new Error('archive-batch-preview-stale');
        if (notSettled.get(input.bindingId)) throw new Error('archive-batch-recovery-required');
        const at = new Date(now()).toISOString();
        const row = { id: randomUUID(), binding_id: input.bindingId, status: 'applying', error: null, started_at: at, updated_at: at,
          steps: plan.steps.map(({ content, ...step }, index) => ({ ...step,
            ...(step.kind === 'write' ? { baselineContent: plan.operations.find(operation => operation.targetPath === step.targetPath).before,
              proposalContent: content, ...recoveryExcerpt(plan.operations.find(operation => operation.targetPath === step.targetPath).before, content) } : {}),
            proposalId: randomUUID(), status: 'waiting' })) };
        db.prepare(`INSERT INTO ${TABLE}(id,binding_id,digest,status,steps,error,started_at,updated_at) VALUES(?,?,?,?,?,NULL,?,?)`)
          .run(row.id, row.binding_id, plan.digest, row.status, JSON.stringify(row.steps), at, at);
        try {
          for (let index = 0; index < row.steps.length; index += 1) {
            if (closed) throw new Error('archive-batch-interrupted');
            const step = row.steps[index];
            step.status = 'attempting';
            save(row);
            if (step.kind === 'move') {
              if (ownsReferences.get(step.sourcePath, step.sourcePath, row.binding_id, step.sourcePath, row.binding_id)) {
                throw new Error('archive-batch-source-referenced');
              }
              await writer.move({ bindingId: row.binding_id, sourcePath: step.sourcePath, targetPath: step.targetPath,
                expectedDigest: step.baselineDigest, ...(step.sourceIdentity ? { expectedIdentity: step.sourceIdentity } : {}) });
            } else {
              await writer({ bindingId: row.binding_id, relativePath: step.targetPath, proposalId: step.proposalId,
                expectedDigest: step.baselineDigest, proposalDigest: step.proposalDigest, content: plan.steps[index].content });
            }
            step.status = 'applied';
            save(row);
          }
          row.status = 'applied';
          save(row);
          return publicRow(row);
        } catch (error) {
          row.error = safeReason(error);
          return rollback(row);
        }
      });
    },
    recover(input) {
      if (!exact(input, ['bindingId', 'batchId', 'digest']) || typeof input.batchId !== 'string'
        || !/^[a-f0-9]{64}$/u.test(input.digest ?? '')
        || !/^[a-f0-9-]{36}$/u.test(input.batchId)) throw new Error('archive-batch-input-invalid');
      return mutate(async () => {
        await binding(input.bindingId);
        const currentPreview = await recoveryPreview(input.bindingId, input.batchId);
        if (currentPreview.digest !== input.digest) throw new Error('archive-batch-preview-stale');
        const stored = rowById.get(input.batchId, input.bindingId);
        if (!stored || !['applying', 'rolling-back', 'needs-recovery', 'applied', 'restored'].includes(stored.status)) {
          throw new Error('archive-batch-receipt-not-found');
        }
        const row = decode(stored);
        if (row.status === 'restored') return publicRow(row);
        return rollback(row);
      });
    },
    async close() {
      closed = true;
      await active?.catch(() => {});
    },
  });
}
