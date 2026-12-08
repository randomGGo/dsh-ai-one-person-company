import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createArchiveRecoveryWorkspace } from '../src/host/archive-recovery-workspace.mjs';
import { readManifestSnapshot } from '../../../src/main/recovery/recovery-service.ts';

test('manual ZIP and MP4 registrations are explicit, fingerprinted, preserved, and independent of record restore', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recovery-attachments-'));
  const archive = path.join(temp, 'archive');
  const store = new WorkbenchStore(path.join(temp, 'state'));
  const workspace = createArchiveWorkspace({ store, stateDir: path.join(temp, 'state') });
  const recovery = createArchiveRecoveryWorkspace({ store, archiveWorkspace: workspace, requireOwner() {}, autoUpdate: false });
  try {
    fs.mkdirSync(archive, { recursive: true });
    const { bindingId } = await workspace.bindArchiveLocation(archive);
    const folder = path.join(archive, '工作台手动备份附件');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'repo-export.zip'), Buffer.from('synthetic zip payload'));
    fs.writeFileSync(path.join(folder, 'finished.mp4'), Buffer.from('synthetic mp4 payload'));
    fs.writeFileSync(path.join(folder, 'not-selected.zip'), Buffer.from('never registered'));

    let state = await recovery.actions.backupArchiveRecovery({ bindingId, scopes: ['projects'] });
    const oldFingerprint = state.manifest.fingerprint;
    state = await recovery.actions.registerArchiveRecoveryAttachment({ bindingId,
      relativePath: '工作台手动备份附件/repo-export.zip', fingerprint: oldFingerprint });
    expect(state.attachments.attachments).toMatchObject([{ relativePath: '工作台手动备份附件/repo-export.zip', status: 'pending' }]);
    const registeredFingerprint = state.manifest.fingerprint;
    expect(await recovery.actions.registerArchiveRecoveryAttachment({ bindingId,
      relativePath: '工作台手动备份附件/repo-export.zip', fingerprint: oldFingerprint })).toMatchObject({
      manifest: { fingerprint: registeredFingerprint },
    });
    state = await recovery.actions.registerArchiveRecoveryAttachment({ bindingId,
      relativePath: '工作台手动备份附件/finished.mp4', fingerprint: registeredFingerprint });
    expect(state.attachments.attachments).toHaveLength(2);

    const verified = await recovery.actions.verifyArchiveRecoveryAttachment({ bindingId,
      relativePath: '工作台手动备份附件/repo-export.zip', fingerprint: state.manifest.fingerprint });
    expect(verified.status).toBe('matched');

    state = await recovery.actions.backupArchiveRecovery({ bindingId, scopes: ['projects'], fingerprint: state.manifest.fingerprint });
    expect(state.attachments.attachments).toHaveLength(2);
    expect((await readManifestSnapshot(archive)).manifest.attachments).toHaveLength(2);

    fs.writeFileSync(path.join(folder, 'finished.mp4'), Buffer.from('changed synthetic mp4'));
    const changed = await recovery.actions.verifyArchiveRecoveryAttachment({ bindingId,
      relativePath: '工作台手动备份附件/finished.mp4', fingerprint: state.manifest.fingerprint });
    expect(changed.status).toBe('changed');
    fs.rmSync(path.join(folder, 'repo-export.zip'));
    const missing = await recovery.actions.verifyArchiveRecoveryAttachment({ bindingId,
      relativePath: '工作台手动备份附件/repo-export.zip', fingerprint: state.manifest.fingerprint });
    expect(missing.status).toBe('missing');

    await expect(recovery.actions.restoreArchiveRecovery({ bindingId, mode: 'incremental', scopes: ['projects'],
      fingerprint: state.manifest.fingerprint, confirmed: true })).resolves.toMatchObject({ imported: 0, conflicts: [] });
    state = await recovery.actions.unregisterArchiveRecoveryAttachment({ bindingId,
      relativePath: '工作台手动备份附件/repo-export.zip', fingerprint: state.manifest.fingerprint });
    expect(state.attachments.attachments.map(item => item.relativePath)).toEqual(['工作台手动备份附件/finished.mp4']);
    expect((await readManifestSnapshot(archive)).manifest.attachments).toHaveLength(1);
    await expect(recovery.actions.registerArchiveRecoveryAttachment({ bindingId,
      relativePath: '../outside.zip', fingerprint: state.manifest.fingerprint })).rejects.toThrow('attachment-path-invalid');
    await expect(recovery.actions.registerArchiveRecoveryAttachment({ bindingId,
      relativePath: '工作台手动备份附件/not-selected.zip', fingerprint: registeredFingerprint })).rejects.toThrow('manifest-changed');
    const current = await readManifestSnapshot(archive);
    fs.writeFileSync(path.join(archive, '恢复清单.json'), JSON.stringify({ ...current.manifest, attachments: [
      { relativePath: '工作台手动备份附件/bad.zip', digest: 'a'.repeat(64), sizeBytes: 22, displayName: { unsafe: true } },
      { relativePath: '工作台手动备份附件/bad.zip', digest: 'b'.repeat(64), sizeBytes: 22 },
    ] }));
    state = await recovery.actions.getArchiveRecoveryState({ bindingId });
    expect(state.error).toBeNull();
    expect(state.attachments.attachments).toEqual([{ status: 'metadata-invalid' }]);
    await expect(recovery.actions.restoreArchiveRecovery({ bindingId, mode: 'incremental', scopes: ['projects'],
      fingerprint: state.manifest.fingerprint, confirmed: true })).resolves.toMatchObject({ imported: 0, conflicts: [] });
  } finally {
    await recovery.close();
    store.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
