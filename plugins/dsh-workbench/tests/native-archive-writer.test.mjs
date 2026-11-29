import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

import { createNativeArchiveMaintenanceWriter } from '../src/host/native-archive-writer.mjs';

const roots = [];
const BASELINE = '# Synthetic document\nOriginal fixture only.\n';
const PROPOSAL = '# Synthetic document\nReviewed fixture update.\n';
const BINDING_ID = 'temporary-archive-binding';
const digest = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const describeWindows = process.platform === 'win32' ? describe : describe.skip;

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-archive-writer-'));
  roots.push(root);
  const relativePath = '02-Project/Synthetic/notes.md';
  const target = path.join(root, ...relativePath.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, BASELINE, 'utf8');
  const rootStat = await fs.lstat(root, { bigint: true });
  const store = { db: { prepare: () => ({ get: () => ({ root_dev: String(rootStat.dev), root_ino: String(rootStat.ino), binding_id: BINDING_ID }) }) } };
  const archiveWorkspace = { getArchiveLocation: vi.fn(async () => ({ root, identityValid: true, bindingId: BINDING_ID })) };
  return { root, target, relativePath, archiveWorkspace, writer: createNativeArchiveMaintenanceWriter({ store, archiveWorkspace }) };
}

afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });

describe('native archive maintenance writer', () => {
  it('publishes via no-replace rename and can explicitly restore its preserved original', async () => {
    const f = await fixture();
    const proposalId = randomUUID();
    const written = await f.writer({
      proposalId, bindingId: BINDING_ID, relativePath: f.relativePath,
      expectedDigest: digest(BASELINE), proposalDigest: digest(PROPOSAL), content: PROPOSAL,
    });
    expect(written).toMatchObject({ bindingId: BINDING_ID, relativePath: f.relativePath, baselineDigest: digest(BASELINE), proposalDigest: digest(PROPOSAL) });
    expect(await fs.readFile(f.target, 'utf8')).toBe(PROPOSAL);
    const parentFiles = await fs.readdir(path.dirname(f.target));
    expect(parentFiles).toContain(`.notes.md.codex-${proposalId}.original`);
    expect(parentFiles).toContain(`.notes.md.codex-${proposalId}.journal`);
    expect(parentFiles).not.toContain(`.notes.md.codex-${proposalId}.stage`);

    const recovered = await f.writer.recover({
      proposalId, bindingId: BINDING_ID, relativePath: f.relativePath,
      baselineDigest: digest(BASELINE), proposalDigest: digest(PROPOSAL),
    });
    expect(recovered.recovered).toBe(true);
    expect(await fs.readFile(f.target, 'utf8')).toBe(BASELINE);
  }, 20_000);

  it('refuses stale content, a wrong binding and an unsupported host before modifying a file', async () => {
    const f = await fixture();
    await fs.writeFile(f.target, '# Changed outside proposal\n', 'utf8');
    await expect(f.writer({
      proposalId: randomUUID(), bindingId: BINDING_ID, relativePath: f.relativePath,
      expectedDigest: digest(BASELINE), proposalDigest: digest(PROPOSAL), content: PROPOSAL,
    })).rejects.toThrow('archive-native-writer-digest-conflict');
    expect(await fs.readFile(f.target, 'utf8')).toBe('# Changed outside proposal\n');
    await expect(f.writer({
      proposalId: randomUUID(), bindingId: 'wrong-binding', relativePath: f.relativePath,
      expectedDigest: digest('# Changed outside proposal\n'), proposalDigest: digest(PROPOSAL), content: PROPOSAL,
    })).rejects.toThrow('archive-native-writer-binding-changed');
  });

  it('rejects hard-linked targets and paths that leave the bound root', async () => {
    const f = await fixture();
    const second = path.join(path.dirname(f.target), 'second.md');
    await fs.link(f.target, second);
    await expect(f.writer({
      proposalId: randomUUID(), bindingId: BINDING_ID, relativePath: f.relativePath,
      expectedDigest: digest(BASELINE), proposalDigest: digest(PROPOSAL), content: PROPOSAL,
    })).rejects.toThrow('archive-native-writer-target-invalid');
    await expect(f.writer({
      proposalId: randomUUID(), bindingId: BINDING_ID, relativePath: '../outside.md',
      expectedDigest: digest(BASELINE), proposalDigest: digest(PROPOSAL), content: PROPOSAL,
    })).rejects.toThrow('archive-native-writer-path-invalid');
    expect(await fs.readFile(f.target, 'utf8')).toBe(BASELINE);
  });
});

describeWindows('native archive move writer', () => {
  it('moves within the pinned archive without changing content or file identity, and reverses through the same primitive', async () => {
    const f = await fixture();
    const targetPath = '02-Project/Synthetic/renamed.md';
    const target = path.join(f.root, ...targetPath.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    const before = await fs.stat(f.target, { bigint: true });
    const moved = await f.writer.move({ bindingId: BINDING_ID, sourcePath: f.relativePath, targetPath, expectedDigest: digest(BASELINE) });
    expect(moved).toMatchObject({ bindingId: BINDING_ID, sourcePath: f.relativePath, targetPath, digest: digest(BASELINE) });
    const after = await fs.stat(target, { bigint: true });
    expect(`${after.dev}:${after.ino}`).toBe(`${before.dev}:${before.ino}`);
    expect(await fs.readFile(target, 'utf8')).toBe(BASELINE);
    await expect(fs.lstat(f.target)).rejects.toMatchObject({ code: 'ENOENT' });

    await f.writer.move({ bindingId: BINDING_ID, sourcePath: targetPath, targetPath: f.relativePath, expectedDigest: digest(BASELINE) });
    const restored = await fs.stat(f.target, { bigint: true });
    expect(`${restored.dev}:${restored.ino}`).toBe(`${before.dev}:${before.ino}`);
    expect(await fs.readFile(f.target, 'utf8')).toBe(BASELINE);
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20_000);

  it('refuses an existing destination without changing either file', async () => {
    const f = await fixture();
    const target = path.join(path.dirname(f.target), 'occupied.md');
    await fs.writeFile(target, 'destination stays unchanged', 'utf8');
    await expect(f.writer.move({ bindingId: BINDING_ID, sourcePath: f.relativePath,
      targetPath: '02-Project/Synthetic/occupied.md', expectedDigest: digest(BASELINE) }))
      .rejects.toThrow('archive-native-writer-move-target-conflict');
    expect(await fs.readFile(f.target, 'utf8')).toBe(BASELINE);
    expect(await fs.readFile(target, 'utf8')).toBe('destination stays unchanged');
  }, 20_000);

  it('rejects wrong binding, unsafe/equal paths, and stale source digest before moving', async () => {
    const f = await fixture();
    const targetPath = '02-Project/Synthetic/renamed.md';
    await expect(f.writer.move({ bindingId: 'wrong-binding', sourcePath: f.relativePath, targetPath, expectedDigest: digest(BASELINE) }))
      .rejects.toThrow('archive-native-writer-binding-changed');
    await expect(f.writer.move({ bindingId: BINDING_ID, sourcePath: f.relativePath, targetPath: '../renamed.md', expectedDigest: digest(BASELINE) }))
      .rejects.toThrow('archive-native-writer-path-invalid');
    await expect(f.writer.move({ bindingId: BINDING_ID, sourcePath: f.relativePath, targetPath: '02-Project/.private/renamed.md', expectedDigest: digest(BASELINE) }))
      .rejects.toThrow('archive-native-writer-path-denied');
    await expect(f.writer.move({ bindingId: BINDING_ID, sourcePath: f.relativePath, targetPath: f.relativePath.toUpperCase(), expectedDigest: digest(BASELINE) }))
      .rejects.toThrow('archive-native-writer-move-path-equal');
    await fs.writeFile(f.target, 'changed outside proposal', 'utf8');
    await expect(f.writer.move({ bindingId: BINDING_ID, sourcePath: f.relativePath, targetPath, expectedDigest: digest(BASELINE) }))
      .rejects.toThrow('archive-native-writer-digest-conflict');
    expect(await fs.readFile(f.target, 'utf8')).toBe('changed outside proposal');
    await expect(fs.lstat(path.join(f.root, ...targetPath.split('/')))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20_000);
});
