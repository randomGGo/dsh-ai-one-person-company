import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createArchiveBatch } from '../src/host/archive-batch.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createNativeArchiveMaintenanceWriter } from '../src/host/native-archive-writer.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';

const activeFixtures = [];
afterEach(async () => {
  for (const fixture of activeFixtures.splice(0)) {
    try { await fixture.product?.close(); }
    finally {
      fixture.store.close();
      if (path.dirname(fixture.base) === os.tmpdir()) await fs.rm(fixture.base, { recursive: true, force: true });
    }
  }
});

async function fixture(desktop = false) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-batch-fixture-'));
  const stateDir = path.join(base, 'workbench');
  const root = path.join(base, 'synthetic-archive');
  const store = new WorkbenchStore(stateDir);
  const absolute = relative => path.join(root, ...relative.split('/'));
  const item = {
    base, root, stateDir, store, product: null, absolute,
    async write(relative, text) { await fs.mkdir(path.dirname(absolute(relative)), { recursive: true }); await fs.writeFile(absolute(relative), text); },
    async read(relative) { return fs.readFile(absolute(relative), 'utf8'); },
  };
  activeFixtures.push(item);
  await item.write('旧位置/说明.md', '# 旧档原文\n');
  await item.write('项目/状态.md', '# 原状态\n');
  await item.write('项目/决定.md', '# 原决定\n');
  if (desktop) {
    ensureDefaultOrganization(store);
    item.product = await createDesktopProduct({ store, stateDir });
    item.owner = (method, ...args) => item.product.invokeOwnerAction(method, args);
    item.bindingId = (await item.owner('bindArchiveLocation', root, { movedArchive: false, switchArchive: false })).bindingId;
  } else {
    item.workspace = createArchiveWorkspace({ store, stateDir });
    item.bindingId = (await item.workspace.bindArchiveLocation(root)).bindingId;
    item.writer = createNativeArchiveMaintenanceWriter({ store, archiveWorkspace: item.workspace });
  }
  return item;
}

const changes = [
  { kind: 'move', sourcePath: '旧位置/说明.md', targetPath: '项目/说明.md' },
  { kind: 'write', targetPath: '项目/状态.md', content: '# 已核对的新状态\n' },
  { kind: 'write', targetPath: '项目/决定.md', content: '# 已核对的新决定\n' },
];

describe.runIf(process.platform === 'win32')('archive batch transactions on the Windows guarded writer', () => {
  it('previews collisions and rejects stale or cross-binding plans before writing, applies a mixed batch and restores originals', async () => {
    const f = await fixture(true);
    const { bindingId } = f;
    expect(f.store.db.prepare("SELECT name FROM main.sqlite_schema WHERE name LIKE 'workbench_archive_health_%' OR name LIKE 'workbench_archive_batches%'").all()).toEqual([]);
    expect(f.store.db.prepare("SELECT name FROM archive_governance.sqlite_schema WHERE type='table' ORDER BY name").all()
      .map(({ name }) => name)).toEqual(['workbench_archive_batches', 'workbench_archive_health_findings', 'workbench_archive_health_state']);
    await expect(Promise.resolve().then(() => f.product.actions.previewArchiveBatch({ bindingId, changes })))
      .rejects.toThrow('archive-batch-owner-required');
    await expect(Promise.resolve().then(() => f.product.actions.previewArchiveBatchRecovery({ bindingId, batchId: '12345678-1234-4234-8234-123456789abc' })))
      .rejects.toThrow('archive-batch-owner-required');
    await expect(f.owner('previewArchiveBatch', { bindingId: 'wrong-binding', changes })).rejects.toThrow('archive-batch-binding-changed');
    const collision = await f.owner('previewArchiveBatch', { bindingId, changes: [changes[0], {
      kind: 'move', sourcePath: '项目/状态.md', targetPath: '项目/决定.md',
    }] });
    expect(collision.canApply).toBe(false);
    expect(collision.operations[1]).toMatchObject({ issue: expect.any(String), before: '# 原决定\n', after: '# 原状态\n' });
    expect(await f.owner('getArchiveBatchState', bindingId)).toMatchObject({ batches: [] });
    expect(await f.read('旧位置/说明.md')).toBe('# 旧档原文\n');

    const preview = await f.owner('previewArchiveBatch', { bindingId, changes });
    await f.write('项目/状态.md', '# 同期用户改动\n');
    await expect(f.owner('applyArchiveBatch', { bindingId, changes, digest: preview.digest })).rejects.toThrow('archive-batch-preview-stale');
    expect(await f.read('旧位置/说明.md')).toBe('# 旧档原文\n');
    const current = await f.owner('previewArchiveBatch', { bindingId, changes });
    const receipt = await f.owner('applyArchiveBatch', { bindingId, changes, digest: current.digest });
    expect(receipt.status).toBe('applied');
    await expect(f.read('旧位置/说明.md')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await f.read('项目/说明.md')).toBe('# 旧档原文\n');
    expect(await f.read('项目/状态.md')).toBe(changes[1].content);
    expect(await f.read('项目/决定.md')).toBe(changes[2].content);
    const reopened = await f.owner('getArchiveBatchState', bindingId);
    expect(reopened.batches[0]).toMatchObject({ id: receipt.id, status: 'applied' });
    expect(f.store.db.prepare('SELECT status FROM archive_governance.workbench_archive_batches WHERE id=?').get(receipt.id)?.status).toBe('applied');
    expect(JSON.stringify(reopened)).not.toContain('已核对的新状态');
    const recoveryPreview = await f.owner('previewArchiveBatchRecovery', { bindingId, batchId: receipt.id });
    expect(recoveryPreview).toMatchObject({ canRecover: true, steps: [
      { kind: 'move', sourcePath: '旧位置/说明.md', targetPath: '项目/说明.md', status: 'ready' },
      { kind: 'write', targetPath: '项目/状态.md', status: 'ready', before: '# 已核对的新状态\n', after: '# 同期用户改动\n' },
      { kind: 'write', targetPath: '项目/决定.md', status: 'ready', before: '# 已核对的新决定\n', after: '# 原决定\n' },
    ] });
    await f.write('项目/决定.md', '# 恢复预览后又编辑\n');
    await expect(Promise.resolve().then(() => f.owner('recoverArchiveBatch', { bindingId, batchId: receipt.id })))
      .rejects.toThrow('archive-batch-input-invalid');
    await expect(f.owner('recoverArchiveBatch', { bindingId, batchId: receipt.id, digest: recoveryPreview.digest }))
      .rejects.toThrow('archive-batch-preview-stale');
    const refreshed = await f.owner('previewArchiveBatchRecovery', { bindingId, batchId: receipt.id });
    expect(refreshed.steps.find(step => step.targetPath === '项目/决定.md')).toMatchObject({ status: 'conflict' });
    await f.write('项目/决定.md', '# 已核对的新决定\n');
    const finalPreview = await f.owner('previewArchiveBatchRecovery', { bindingId, batchId: receipt.id });
    expect((await f.owner('recoverArchiveBatch', { bindingId, batchId: receipt.id, digest: finalPreview.digest })).status).toBe('restored');
    expect(await f.read('旧位置/说明.md')).toBe('# 旧档原文\n');
    expect(await f.read('项目/状态.md')).toBe('# 同期用户改动\n');
    expect(await f.read('项目/决定.md')).toBe('# 原决定\n');
    await expect(f.read('项目/说明.md')).rejects.toMatchObject({ code: 'ENOENT' });
  }, 45_000);

  it('rolls back earlier moves and writes when a later file fails', async () => {
    const f = await fixture();
    const otherArchive = path.join(f.base, 'other-synthetic-archive');
    await fs.mkdir(otherArchive);
    let reachedWrite;
    let releaseWrite;
    const waiting = new Promise(resolve => { reachedWrite = resolve; });
    const resume = new Promise(resolve => { releaseWrite = resolve; });
    const writer = Object.assign(
      async input => {
        if (input.relativePath === '项目/决定.md') throw new Error('archive-batch-sample-write-fault');
        reachedWrite();
        await resume;
        return f.writer(input);
      },
      { move: f.writer.move, recover: f.writer.recover },
    );
    const service = createArchiveBatch({ store: f.store, archiveWorkspace: f.workspace, writer });
    const request = { bindingId: f.bindingId, changes };
    try {
      const { digest } = await service.preview(request);
      const application = service.apply({ ...request, digest });
      await Promise.race([waiting, application.then(() => { throw new Error('expected sample write to be pending'); })]);
      const switching = f.workspace.bindArchiveLocation(otherArchive, { switchArchive: true });
      const pinned = (await f.workspace.getArchiveLocation()).bindingId;
      releaseWrite();
      const result = await application;
      expect(pinned).toBe(f.bindingId);
      expect(result).toMatchObject({ status: 'restored', error: 'archive-batch-sample-write-fault',
        steps: [{ status: 'restored' }, { status: 'restored' }, { status: 'restored' }] });
      expect(await f.read('旧位置/说明.md')).toBe('# 旧档原文\n');
      await expect(f.read('项目/说明.md')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await f.read('项目/状态.md')).toBe('# 原状态\n');
      expect(await f.read('项目/决定.md')).toBe('# 原决定\n');
      expect((await switching).bindingId).not.toBe(f.bindingId);
    } finally { await service.close(); }
  }, 35_000);

  it('loads interrupted steps after reopening and preserves a newer edit during recovery', async () => {
    const f = await fixture();
    const dependencies = { store: f.store, archiveWorkspace: f.workspace, writer: f.writer };
    const initial = createArchiveBatch(dependencies);
    const request = { bindingId: f.bindingId, changes: changes.slice(0, 2) };
    const { digest } = await initial.preview(request);
    const receipt = await initial.apply({ ...request, digest });
    expect(receipt.status).toBe('applied');
    await initial.close();
    f.store.db.prepare("UPDATE workbench_archive_batches SET status='applying' WHERE id=?").run(receipt.id);
    await f.write('项目/状态.md', '# 之后的新编辑\n');
    const reopened = createArchiveBatch(dependencies);
    try {
      expect(await reopened.getState(f.bindingId)).toMatchObject({ batches: [{ status: 'interrupted' }] });
      const otherArchive = path.join(f.base, 'other-synthetic-archive');
      await fs.mkdir(otherArchive);
      await expect(f.workspace.bindArchiveLocation(otherArchive, { switchArchive: true })).rejects.toThrow('archive-batch-recovery-required');
      const recoveryPreview = await reopened.previewRecovery({ bindingId: f.bindingId, batchId: receipt.id });
      const recovered = await reopened.recover({ bindingId: f.bindingId, batchId: receipt.id, digest: recoveryPreview.digest });
      expect(recovered).toMatchObject({ status: 'needs-recovery',
        steps: [{ status: 'restored' }, { status: 'needs-recovery', reason: 'archive-batch-recovery-content-changed' }] });
      expect(await f.read('项目/状态.md')).toBe('# 之后的新编辑\n');
      expect(await f.read('旧位置/说明.md')).toBe('# 旧档原文\n');
    } finally { await reopened.close(); }
  }, 35_000);

  it('keeps full recovery content while bounding stored display excerpts', async () => {
    const f = await fixture();
    const original = `# 原文\n${'a'.repeat(6000)}\n`;
    const proposed = `# 新文\n${'b'.repeat(6000)}\n`;
    await f.write('项目/状态.md', original);
    const service = createArchiveBatch({ store: f.store, archiveWorkspace: f.workspace, writer: f.writer });
    try {
      const request = { bindingId: f.bindingId, changes: [{ kind: 'write', targetPath: '项目/状态.md', content: proposed }] };
      const plan = await service.preview(request);
      const receipt = await service.apply({ ...request, digest: plan.digest });
      const saved = JSON.parse(f.store.db.prepare('SELECT steps FROM workbench_archive_batches WHERE id=?').get(receipt.id).steps)[0];
      expect(saved).toMatchObject({ baselineContent: original, proposalContent: proposed, recoveryExcerptOnly: true });
      expect(saved.recoveryBefore.length).toBeLessThanOrEqual(4000);
      expect(saved.recoveryAfter.length).toBeLessThanOrEqual(4000);
      f.store.db.prepare('UPDATE workbench_archive_batches SET steps=? WHERE id=?')
        .run(JSON.stringify([{ ...saved, recoveryBefore: undefined, recoveryAfter: undefined, recoveryExcerptOnly: undefined }]), receipt.id);
      const legacyPreview = await service.previewRecovery({ bindingId: f.bindingId, batchId: receipt.id });
      expect(legacyPreview.steps[0]).toMatchObject({ excerptOnly: true });
      expect(legacyPreview.steps[0].before.length).toBeLessThanOrEqual(4000);
      expect(legacyPreview.steps[0].after.length).toBeLessThanOrEqual(4000);
      await expect(service.recover({ bindingId: f.bindingId, batchId: receipt.id, digest: legacyPreview.digest })).resolves.toMatchObject({ status: 'restored' });
      expect(await f.read('项目/状态.md')).toBe(original);
    } finally { await service.close(); }
  }, 35_000);

  it('refuses to undo a move onto a different file with identical contents', async () => {
    const f = await fixture();
    const service = createArchiveBatch({ store: f.store, archiveWorkspace: f.workspace, writer: f.writer });
    try {
      const request = { bindingId: f.bindingId, changes: [{ kind: 'move', sourcePath: '旧位置/说明.md', targetPath: '项目/说明.md' }] };
      const plan = await service.preview(request);
      const receipt = await service.apply({ ...request, digest: plan.digest });
      const target = f.absolute('项目/说明.md');
      const replacement = f.absolute('项目/替换.md');
      const displaced = f.absolute('项目/移走的原文件.md');
      await fs.writeFile(replacement, '# 旧档原文\n');
      await fs.rename(target, displaced);
      await fs.rename(replacement, target);
      const recovery = await service.previewRecovery({ bindingId: f.bindingId, batchId: receipt.id });
      expect(recovery.steps[0]).toMatchObject({ status: 'conflict' });
      const result = await service.recover({ bindingId: f.bindingId, batchId: receipt.id, digest: recovery.digest });
      expect(result.status).toBe('needs-recovery');
      expect(await f.read('项目/说明.md')).toBe('# 旧档原文\n');
      await expect(f.read('旧位置/说明.md')).rejects.toMatchObject({ code: 'ENOENT' });

      f.store.db.prepare("UPDATE workbench_archive_batches SET status='restored' WHERE id=?").run(receipt.id);
      await f.write('旧位置/说明.md', '# 旧档原文\n');
      const secondRequest = { bindingId: f.bindingId, changes: [{ kind: 'move', sourcePath: '旧位置/说明.md', targetPath: '项目/第二份.md' }] };
      const secondPlan = await service.preview(secondRequest);
      const secondReceipt = await service.apply({ ...secondRequest, digest: secondPlan.digest });
      await fs.rename(f.absolute('项目/第二份.md'), f.absolute('旧位置/说明.md'));
      const secondReplacement = f.absolute('旧位置/替换.md');
      const displacedSource = f.absolute('旧位置/移走的原文件.md');
      await fs.writeFile(secondReplacement, '# 旧档原文\n');
      await fs.rename(f.absolute('旧位置/说明.md'), displacedSource);
      await fs.rename(secondReplacement, f.absolute('旧位置/说明.md'));
      const alreadyRestoredPreview = await service.previewRecovery({ bindingId: f.bindingId, batchId: secondReceipt.id });
      expect(alreadyRestoredPreview.steps[0]).toMatchObject({ status: 'conflict' });
      await expect(service.recover({ bindingId: f.bindingId, batchId: secondReceipt.id, digest: alreadyRestoredPreview.digest }))
        .resolves.toMatchObject({ status: 'needs-recovery' });
      expect(await f.read('旧位置/说明.md')).toBe('# 旧档原文\n');
    } finally { await service.close(); }
  }, 35_000);
});
