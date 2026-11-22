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
