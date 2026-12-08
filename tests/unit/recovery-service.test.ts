import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { planIncremental, readManifest, readManifestSnapshot, RECOVERY_FORMAT_VERSION, RecoveryService, writeManifest, createManifest } from '../../src/main/recovery/recovery-service';
import type { RecoveryDataAdapter, RecoveryRecord } from '../../src/shared/recovery-types';

const temps: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-recovery-synthetic-'));
  temps.push(dir);
  return dir;
}
afterEach(async () => { await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const rec = (id: string, updatedAt: string, value: unknown): RecoveryRecord => ({ type: 'project:record', id, updatedAt, value });

describe('archive recovery manifest', () => {
  it('writes a versioned manifest and reads it back without touching other files', async () => {
    const dir = await tempDir();
    const manifest = createManifest({ archiveId: 'synthetic-archive', generatedAt: '2026-01-01T00:00:00Z', coverage: ['projects'], records: [rec('p1', '2026-01-01T00:00:00Z', { name: '示例' })] });
    await writeManifest(dir, manifest);
    expect(await readManifest(dir)).toEqual(manifest);
    expect(JSON.parse(await readFile(path.join(dir, '恢复清单.json'), 'utf8')).formatVersion).toBe(1);
    const snapshot = await readManifestSnapshot(dir);
    expect(snapshot.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot.summary.records).toBe(1);
    await writeManifest(dir, { ...manifest, generatedAt: '2026-01-02T00:00:00Z' });
  });

  it('keeps local data on equal-time conflicts and accepts newer incoming records', () => {
    const local = [rec('equal', '2026-01-01T00:00:00Z', { name: '本机' }), rec('newer-local', '2026-01-02T00:00:00Z', { name: '保留' })];
    const incoming = [rec('equal', '2026-01-01T00:00:00Z', { name: '档案' }), rec('newer-local', '2026-01-01T00:00:00Z', { name: '旧版本' }), rec('new', '2026-01-03T00:00:00Z', { name: '导入' })];
    const plan = planIncremental(local, incoming);
    expect(plan.importRecords.map((item) => item.id)).toEqual(['new']);
    expect(plan.conflicts.map((item) => item.id)).toEqual(['equal']);
    expect(plan.keptLocal.map((item) => item.id)).toEqual(['equal', 'newer-local']);
  });

  it('requires explicit overwrite confirmation before reading or applying a restore', async () => {
    const dir = await tempDir();
    let applied = false;
    const adapter: RecoveryDataAdapter = {
      listRecords: async () => [],
      applyRecords: async () => { applied = true; return { imported: 0, keptLocal: 0, conflicts: [], skipped: 0 }; },
    };
    const service = new RecoveryService(adapter);
    await expect(service.restore(dir, 'overwrite', ['projects'], false)).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(applied).toBe(false);
  });

  it('stops on a future format version before invoking persistence', async () => {
    const dir = await tempDir();
    await writeManifest(dir, { format: 'dsh-workbench-recovery', formatVersion: RECOVERY_FORMAT_VERSION + 1, archiveId: 's', generatedAt: 'x', coverage: ['projects'], records: [] });
    const adapter: RecoveryDataAdapter = { listRecords: async () => [], applyRecords: async () => { throw new Error('must not apply'); } };
    await expect(new RecoveryService(adapter).restore(dir, 'incremental', ['projects'], false)).rejects.toThrow('更新插件后再恢复');
  });

  it('keeps legacy records with missing identity or time unresolved while retaining their other fields', async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, '恢复清单.json'), JSON.stringify({ format: 'dsh-workbench-recovery', formatVersion: 1, records: [
      { type: 'project:record', value: { name: 'needs-check' } },
      { type: 'project:record', id: 'has-id', value: { name: 'time-missing' } },
    ] }));
    const manifest = await readManifest(dir);
    expect(manifest.coverage).toEqual(['projects']);
    expect(manifest.records[0]).toMatchObject({ id: 'unidentified-0', updatedAt: '', value: { name: 'needs-check' } });
    expect(manifest.records[1]).toMatchObject({ id: 'has-id', updatedAt: '' });
  });

  it('rejects duplicate identities and keeps an invalid-time new record in the unresolved plan', async () => {
    const duplicate = rec('same', '2026-01-01T00:00:00Z', { value: 1 });
    expect(() => createManifest({ archiveId: 's', coverage: ['projects'], records: [duplicate, duplicate] })).toThrow('重复编号');
    const plan = planIncremental([], [rec('bad-time', 'not-a-date', { value: 2 })]);
    expect(plan.importRecords).toEqual([]);
    expect(plan.conflicts.map((item) => item.id)).toEqual(['bad-time']);
  });

  it('binds restore to the preview digest so changed manifests are not applied', async () => {
    const dir = await tempDir();
    const manifest = createManifest({ archiveId: 'synthetic', coverage: ['projects'], records: [rec('p1', '2026-01-01T00:00:00Z', {})] });
    await writeManifest(dir, manifest);
    const { digest } = await readManifestSnapshot(dir);
    await writeManifest(dir, { ...manifest, generatedAt: '2026-01-02T00:00:00Z' });
    let applied = false;
    const adapter: RecoveryDataAdapter = { listRecords: async () => [], applyRecords: async () => { applied = true; return { imported: 0, keptLocal: 0, conflicts: [], skipped: 0 }; } };
    await expect(new RecoveryService(adapter).restore(dir, 'incremental', ['projects'], false, digest)).rejects.toThrow('已变化');
    expect(applied).toBe(false);
  });

  it('binds manifest writes to the preview digest and rechecks archive binding before replacement', async () => {
    const dir = await tempDir();
    const original = createManifest({ archiveId: 'synthetic', coverage: ['projects'], records: [rec('p1', '2026-01-01T00:00:00Z', { value: 1 })] });
    await writeManifest(dir, original);
    const { digest } = await readManifestSnapshot(dir);
    const changed = { ...original, generatedAt: '2026-01-02T00:00:00Z' };
    let checks = 0;
    await expect(writeManifest(dir, changed, { expectedDigest: digest, verifyBinding: async () => ++checks === 1 }))
      .rejects.toThrow('协作档案绑定已变化');
    expect(await readManifest(dir)).toEqual(original);
    expect(await readdir(dir)).toEqual(['恢复清单.json']);
    await expect(writeManifest(dir, changed, { expectedDigest: '0'.repeat(64) })).rejects.toThrow('预览后发生变化');
    expect(await readManifest(dir)).toEqual(original);
  });

  it('uses a newer format only when the owner includes the separate Agent instruction scope', async () => {
    const dir = await tempDir();
    const base = { archiveId: 'synthetic', records: [] };
    expect(createManifest({ ...base, coverage: ['agents'] }).formatVersion).toBe(1);
    const selected = createManifest({ ...base, coverage: ['agent-instructions'] });
    expect(selected.formatVersion).toBe(2);
    await writeManifest(dir, selected);
    expect(await readManifest(dir)).toEqual(selected);
  });

  it('passes unresolved task checkpoints with the verified manifest digest to the durable evidence adapter', async () => {
    const dir = await tempDir();
    const checkpoint: RecoveryRecord = { type: 'task:pending-checkpoint', id: 'task-old', updatedAt: '', value: {
      originalTaskId: 'task-old', goal: '合成待核对任务', sourceStatus: 'running', reason: '未知在途状态',
    } };
    await writeManifest(dir, createManifest({ archiveId: 'synthetic', coverage: ['tasks'], records: [checkpoint] }));
    const { digest } = await readManifestSnapshot(dir);
    const applied: Parameters<RecoveryDataAdapter['applyRecords']>[0][] = [];
    const adapter: RecoveryDataAdapter = {
      listRecords: async () => [],
      applyRecords: async (input) => {
        applied.push(input);
        return { imported: 1, keptLocal: 0, conflicts: [checkpoint], skipped: 0 };
      },
    };
    const result = await new RecoveryService(adapter).restore(dir, 'incremental', ['tasks'], true, digest, { archiveBindingId: 'synthetic-binding' });
    expect(applied[0]?.records).toEqual([checkpoint]);
    expect(applied[0]?.sourceManifestDigest).toBe(digest);
    expect(applied[0]?.archiveBindingId).toBe('synthetic-binding');
    expect(applied[0]?.sourceArchiveId).toBe('synthetic');
    expect(result.conflicts).toEqual([checkpoint]);
  });
});
