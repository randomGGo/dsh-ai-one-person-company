import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fsPromises from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createCooperativeArchiveMaintenanceWriter, cooperativeArchiveScopeDigest } from '../src/host/cooperative-archive-writer.mjs';

const isPosixTarget = process.platform === 'linux' || process.platform === 'darwin';
const describePosix = isPosixTarget ? describe : describe.skip;
const metadata = { uid: 1, gid: 1, mode: 0o644, flags: 0, xattrs: {}, acl: null };

async function makeRecoveryBoundaryFixture({ phase = 'prepared', targetMetadata = metadata, targetMetadataError = null } = {}) {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'dsh-coop-recovery-boundary-'));
  const parent = path.join(root, 'Project');
  await fsPromises.mkdir(parent);
  const target = path.join(parent, 'proposal.md');
  const baseline = '# Frozen baseline\n';
  const proposal = '# Published proposal\n';
  const transactionId = randomUUID();
  const backup = path.join(parent, `.codex-archive-${transactionId}`, 'original.md');
  const journalPath = path.join(path.dirname(backup), 'journal.json');
  await fsPromises.mkdir(path.dirname(backup));
  await fsPromises.writeFile(target, proposal, { mode: 0o644 });
  await fsPromises.writeFile(backup, baseline, { mode: 0o644 });
  const originalIdentity = path.join(parent, 'original-identity.md');
  await fsPromises.writeFile(originalIdentity, baseline, { mode: 0o644 });
  const rootStat = await fsPromises.stat(root, { bigint: true });
  const targetStat = await fsPromises.stat(target, { bigint: true });
  const backupStat = await fsPromises.stat(backup, { bigint: true });
  const originalStat = await fsPromises.stat(originalIdentity, { bigint: true });
  const bindingId = 'synthetic-recovery-binding';
  const store = { db: { prepare: () => ({ get: () => ({ root_dev: String(rootStat.dev),
    root_ino: String(rootStat.ino), binding_id: bindingId }) }) } };
  const archiveWorkspace = { getArchiveLocation: async () => ({ identityValid: true, bindingId, root }) };
  let targetInspectCalls = 0;
  const metadataRunner = async (args) => {
    if (args[0] !== 'inspect') throw new Error('unexpected metadata action');
    if (path.resolve(args[1]) === path.resolve(target)) {
      targetInspectCalls++;
      if (targetMetadataError) throw new Error(targetMetadataError);
      return targetMetadata;
    }
    return metadata;
  };
  const writer = createCooperativeArchiveMaintenanceWriter({ store, archiveWorkspace, platform: 'linux', metadataRunner,
    lockRunner: async () => async () => {}, syncDirectoryRunner: async () => {}, syncFileRunner: async () => {} });
  const scope = { proposalId: randomUUID(), transactionId, bindingId,
    rootDev: String(rootStat.dev), rootIno: String(rootStat.ino), relativePath: 'Project/proposal.md',
    expectedDigest: createHash('sha256').update(baseline).digest('hex'),
    proposalDigest: createHash('sha256').update(proposal).digest('hex') };
  const metadataDigest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex');
  const grant = { ...scope, scopeVersion: 1, assurance: 'cooperative', targetDev: String(originalStat.dev),
    targetIno: String(originalStat.ino), metadataDigest };
  grant.scopeDigest = cooperativeArchiveScopeDigest(scope, grant);
  const record = { scopeVersion: 1, assurance: 'cooperative', scopeDigest: grant.scopeDigest,
    proposalId: scope.proposalId, transactionId: scope.transactionId, bindingId,
    rootDev: scope.rootDev, rootIno: scope.rootIno, relativePath: scope.relativePath,
    baselineDigest: scope.expectedDigest, proposalDigest: scope.proposalDigest, metadataDigest,
    targetDev: grant.targetDev, targetIno: grant.targetIno,
    backupDev: String(backupStat.dev), backupIno: String(backupStat.ino),
    stageDev: String(targetStat.dev), stageIno: String(targetStat.ino), phase };
  await fsPromises.writeFile(journalPath, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  return { root, target, backup, writer, grant, baseline, proposal, metadataDigest,
    targetInspectCalls: () => targetInspectCalls };
}

describe('cooperative archive writer synthetic transaction seam', () => {
  async function expectRecoveryBoundaryFailure(fixture, expectedError, expectedInspectCalls) {
    const targetBefore = await fsPromises.stat(fixture.target, { bigint: true });
    const backupBefore = await fsPromises.stat(fixture.backup, { bigint: true });
    const targetBytes = await fsPromises.readFile(fixture.target);
    const backupBytes = await fsPromises.readFile(fixture.backup);
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    let targetUnlinkAttempts = 0;
    const unlinkSpy = vi.spyOn(fsPromises, 'unlink').mockImplementation(async (file, ...args) => {
      if (path.resolve(String(file)) === path.resolve(fixture.target)) {
        targetUnlinkAttempts++;
        throw new Error('audit-stop-before-target-unlink');
      }
      return originalUnlink(file, ...args);
    });
    try {
      const failure = await fixture.writer.recover({ ...fixture.grant, baselineDigest: fixture.grant.expectedDigest }).then(
        () => null, (error) => error);
      const targetAfter = await fsPromises.stat(fixture.target, { bigint: true });
      const backupAfter = await fsPromises.stat(fixture.backup, { bigint: true });
      const observed = {
        error: failure?.message ?? null,
        targetInspectCalls: fixture.targetInspectCalls(),
        targetUnlinkAttempts,
        targetIdentityUnchanged: targetAfter.dev === targetBefore.dev && targetAfter.ino === targetBefore.ino,
        backupIdentityUnchanged: backupAfter.dev === backupBefore.dev && backupAfter.ino === backupBefore.ino,
        targetBytesUnchanged: (await fsPromises.readFile(fixture.target)).equals(targetBytes),
        backupBytesUnchanged: (await fsPromises.readFile(fixture.backup)).equals(backupBytes),
      };
      expect(observed).toEqual({ error: expectedError, targetInspectCalls: expectedInspectCalls, targetUnlinkAttempts: 0,
        targetIdentityUnchanged: true, backupIdentityUnchanged: true, targetBytesUnchanged: true, backupBytesUnchanged: true });
    } finally {
      unlinkSpy.mockRestore();
      await fsPromises.rm(fixture.root, { recursive: true, force: true });
    }
  }

  it('rejects a recovery target whose metadata differs from the frozen summary before unlink', async () => {
    const fixture = await makeRecoveryBoundaryFixture({ targetMetadata: { ...metadata, mode: 0o600 } });
    await expectRecoveryBoundaryFailure(fixture, 'cooperative-archive-recovery-metadata-conflict', 1);
  });

  it('rejects a recovery target when its metadata query fails before unlink', async () => {
    const fixture = await makeRecoveryBoundaryFixture({ targetMetadataError: 'synthetic-target-metadata-query-error' });
    await expectRecoveryBoundaryFailure(fixture, 'synthetic-target-metadata-query-error', 1);
  });

  it('rejects an unknown journal phase before unlink when target metadata matches', async () => {
    const fixture = await makeRecoveryBoundaryFixture({ phase: 'unexpected-phase' });
    await expectRecoveryBoundaryFailure(fixture, 'cooperative-archive-journal-phase-invalid', 0);
  });

  it('publishes by hardlink no-replace and restores its independent snapshot', async () => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'dsh-coop-writer-'));
    const parent = path.join(root, 'Project');
    await fsPromises.mkdir(parent);
    const target = path.join(parent, 'proposal.md');
    const baseline = '# Baseline\n';
    const proposal = '# Proposal\n';
    await fsPromises.writeFile(target, baseline, { mode: 0o644 });
    const rootStat = await fsPromises.stat(root, { bigint: true });
    const bindingId = 'synthetic-binding';
    const store = { db: { prepare: () => ({ get: () => ({ root_dev: String(rootStat.dev), root_ino: String(rootStat.ino), binding_id: bindingId }) }) } };
    const archiveWorkspace = { getArchiveLocation: async () => ({ identityValid: true, bindingId, root }) };
    const metadataRunner = async (args) => {
      if (args[0] === 'inspect') return metadata;
      if (args[0] === 'copy') { await fsPromises.copyFile(args[1], args[2], fs.constants.COPYFILE_EXCL); return metadata; }
      throw new Error('unexpected metadata action');
    };
    const writer = createCooperativeArchiveMaintenanceWriter({ store, archiveWorkspace, platform: 'linux', metadataRunner,
      lockRunner: async () => async () => {}, syncDirectoryRunner: async () => {}, syncFileRunner: async () => {} });
    const scope = { proposalId: randomUUID(), transactionId: randomUUID(), bindingId,
      rootDev: String(rootStat.dev), rootIno: String(rootStat.ino), relativePath: 'Project/proposal.md',
      expectedDigest: createHash('sha256').update(baseline).digest('hex'),
      proposalDigest: createHash('sha256').update(proposal).digest('hex') };
    try {
      const preflight = await writer.preflight(scope);
      const grant = { ...scope, scopeVersion: 1, assurance: 'cooperative', targetDev: preflight.targetDev,
        targetIno: preflight.targetIno, metadataDigest: preflight.metadataDigest };
      grant.scopeDigest = cooperativeArchiveScopeDigest(scope, grant);
      const receipt = await writer({ ...grant, content: proposal });
      expect(receipt.scopeDigest).toBe(grant.scopeDigest);
      expect(receipt.publishedIno).not.toBe(receipt.originalTargetIno);
      expect(await fsPromises.readFile(target, 'utf8')).toBe(proposal);
      const recovered = await writer.recover({ ...grant, baselineDigest: scope.expectedDigest });
      expect(recovered.recovered).toBe(true);
      expect(await fsPromises.readFile(target, 'utf8')).toBe(baseline);
      expect((await writer.recover({ ...grant, baselineDigest: scope.expectedDigest })).recovered).toBe(true);
      expect((await fsPromises.stat(target, { bigint: true })).nlink).toBe(1n);
      const nextProposal = '# Next proposal\n';
      const nextScope = { ...scope, proposalId: randomUUID(), transactionId: randomUUID(),
        proposalDigest: createHash('sha256').update(nextProposal).digest('hex') };
      const nextPreflight = await writer.preflight(nextScope);
      const nextGrant = { ...nextScope, scopeVersion: 1, assurance: 'cooperative', targetDev: nextPreflight.targetDev,
        targetIno: nextPreflight.targetIno, metadataDigest: nextPreflight.metadataDigest };
      nextGrant.scopeDigest = cooperativeArchiveScopeDigest(nextScope, nextGrant);
      await writer({ ...nextGrant, content: nextProposal });
      expect(await fsPromises.readFile(target, 'utf8')).toBe(nextProposal);
    } finally {
      await fsPromises.rm(root, { recursive: true, force: true });
    }
  });

  it('recovers a journal-less pre-commit interruption only while the exact baseline remains', async () => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'dsh-coop-journalless-'));
    const parent = path.join(root, 'Project');
    await fsPromises.mkdir(parent);
    const target = path.join(parent, 'proposal.md');
    const baseline = '# Baseline\n';
    const proposal = '# Proposal\n';
    await fsPromises.writeFile(target, baseline, { mode: 0o644 });
    const rootStat = await fsPromises.stat(root, { bigint: true });
    const bindingId = 'synthetic-binding';
    let interruptBeforeJournal = true;
    const store = { db: { prepare: () => ({ get: () => ({ root_dev: String(rootStat.dev), root_ino: String(rootStat.ino), binding_id: bindingId }) }) } };
    const archiveWorkspace = { getArchiveLocation: async () => ({ identityValid: true, bindingId, root }) };
    const metadataRunner = async (args) => {
      if (args[0] === 'inspect') return metadata;
      if (args[0] === 'copy') {
        await fsPromises.copyFile(args[1], args[2], fs.constants.COPYFILE_EXCL);
        if (interruptBeforeJournal && path.basename(args[2]) === 'stage.md') throw new Error('synthetic-interrupt-before-journal');
        return metadata;
      }
      throw new Error('unexpected metadata action');
    };
    const writer = createCooperativeArchiveMaintenanceWriter({ store, archiveWorkspace, platform: 'linux', metadataRunner,
      lockRunner: async () => async () => {}, syncDirectoryRunner: async () => {}, syncFileRunner: async () => {} });
    const scope = { proposalId: randomUUID(), transactionId: randomUUID(), bindingId,
      rootDev: String(rootStat.dev), rootIno: String(rootStat.ino), relativePath: 'Project/proposal.md',
      expectedDigest: createHash('sha256').update(baseline).digest('hex'),
      proposalDigest: createHash('sha256').update(proposal).digest('hex') };
    try {
      const preflight = await writer.preflight(scope);
      const grant = { ...scope, scopeVersion: 1, assurance: 'cooperative', targetDev: preflight.targetDev,
        targetIno: preflight.targetIno, metadataDigest: preflight.metadataDigest };
      grant.scopeDigest = cooperativeArchiveScopeDigest(scope, grant);
      await expect(writer({ ...grant, content: proposal })).rejects.toThrow('synthetic-interrupt-before-journal');
      const recovered = await writer.recover({ ...grant, baselineDigest: scope.expectedDigest });
      expect(recovered).toMatchObject({ recovered: true, baselineVerified: true, artifactsRetained: true });
      expect(await fsPromises.readFile(target, 'utf8')).toBe(baseline);
      expect((await fsPromises.stat(target, { bigint: true })).nlink).toBe(1n);
      await fsPromises.writeFile(target, '# Unexpected\n');
      await expect(writer.recover({ ...grant, baselineDigest: scope.expectedDigest }))
        .rejects.toThrow('cooperative-archive-recovery-journalless-baseline-conflict');
      await fsPromises.writeFile(target, baseline);
      interruptBeforeJournal = false;
      const nextProposal = '# After recovery\n';
      const nextScope = { ...scope, proposalId: randomUUID(), transactionId: randomUUID(),
        proposalDigest: createHash('sha256').update(nextProposal).digest('hex') };
      const nextPreflight = await writer.preflight(nextScope);
      const nextGrant = { ...nextScope, scopeVersion: 1, assurance: 'cooperative', targetDev: nextPreflight.targetDev,
        targetIno: nextPreflight.targetIno, metadataDigest: nextPreflight.metadataDigest };
      nextGrant.scopeDigest = cooperativeArchiveScopeDigest(nextScope, nextGrant);
      await writer({ ...nextGrant, content: nextProposal });
      expect(await fsPromises.readFile(target, 'utf8')).toBe(nextProposal);
    } finally {
      await fsPromises.rm(root, { recursive: true, force: true });
    }
  });

  it('preserves the published proposal if its recovery backup is missing', async () => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'dsh-coop-missing-backup-'));
    const parent = path.join(root, 'Project');
    await fsPromises.mkdir(parent);
    const target = path.join(parent, 'proposal.md');
    const baseline = '# Baseline\n';
    const proposal = '# Proposal\n';
    await fsPromises.writeFile(target, baseline, { mode: 0o644 });
    const rootStat = await fsPromises.stat(root, { bigint: true });
    const bindingId = 'synthetic-binding';
    const store = { db: { prepare: () => ({ get: () => ({ root_dev: String(rootStat.dev), root_ino: String(rootStat.ino), binding_id: bindingId }) }) } };
    const archiveWorkspace = { getArchiveLocation: async () => ({ identityValid: true, bindingId, root }) };
    const metadataRunner = async (args) => {
      if (args[0] === 'inspect') return metadata;
      if (args[0] === 'copy') { await fsPromises.copyFile(args[1], args[2], fs.constants.COPYFILE_EXCL); return metadata; }
      throw new Error('unexpected metadata action');
    };
    const writer = createCooperativeArchiveMaintenanceWriter({ store, archiveWorkspace, platform: 'linux', metadataRunner,
      lockRunner: async () => async () => {}, syncDirectoryRunner: async () => {}, syncFileRunner: async () => {} });
    const scope = { proposalId: randomUUID(), transactionId: randomUUID(), bindingId,
      rootDev: String(rootStat.dev), rootIno: String(rootStat.ino), relativePath: 'Project/proposal.md',
      expectedDigest: createHash('sha256').update(baseline).digest('hex'),
      proposalDigest: createHash('sha256').update(proposal).digest('hex') };
    try {
      const preflight = await writer.preflight(scope);
      const grant = { ...scope, scopeVersion: 1, assurance: 'cooperative', targetDev: preflight.targetDev,
        targetIno: preflight.targetIno, metadataDigest: preflight.metadataDigest };
      grant.scopeDigest = cooperativeArchiveScopeDigest(scope, grant);
      await writer({ ...grant, content: proposal });
      const publishedBefore = await fsPromises.stat(target, { bigint: true });
      const publishedContent = await fsPromises.readFile(target);
      await fsPromises.unlink(path.join(parent, `.codex-archive-${scope.transactionId}`, 'original.md'));
      await expect(writer.recover({ ...grant, baselineDigest: scope.expectedDigest }))
        .rejects.toThrow('cooperative-archive-recovery-backup-invalid');
      const publishedAfter = await fsPromises.stat(target, { bigint: true });
      expect(publishedAfter.dev).toBe(publishedBefore.dev);
      expect(publishedAfter.ino).toBe(publishedBefore.ino);
      expect(await fsPromises.readFile(target)).toEqual(publishedContent);
    } finally {
      await fsPromises.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a journal whose path binding changed while its scope digest stayed intact', async () => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'dsh-coop-journal-binding-'));
    const parent = path.join(root, 'Project');
    await fsPromises.mkdir(parent);
    const target = path.join(parent, 'proposal.md');
    const baseline = '# Baseline\n';
    const proposal = '# Proposal\n';
    await fsPromises.writeFile(target, baseline, { mode: 0o644 });
    const rootStat = await fsPromises.stat(root, { bigint: true });
    const bindingId = 'synthetic-binding';
    const store = { db: { prepare: () => ({ get: () => ({ root_dev: String(rootStat.dev), root_ino: String(rootStat.ino), binding_id: bindingId }) }) } };
    const archiveWorkspace = { getArchiveLocation: async () => ({ identityValid: true, bindingId, root }) };
    const metadataRunner = async (args) => {
      if (args[0] === 'inspect') return metadata;
      if (args[0] === 'copy') { await fsPromises.copyFile(args[1], args[2], fs.constants.COPYFILE_EXCL); return metadata; }
      throw new Error('unexpected metadata action');
    };
    const writer = createCooperativeArchiveMaintenanceWriter({ store, archiveWorkspace, platform: 'linux', metadataRunner,
      lockRunner: async () => async () => {}, syncDirectoryRunner: async () => {}, syncFileRunner: async () => {} });
    const scope = { proposalId: randomUUID(), transactionId: randomUUID(), bindingId,
      rootDev: String(rootStat.dev), rootIno: String(rootStat.ino), relativePath: 'Project/proposal.md',
      expectedDigest: createHash('sha256').update(baseline).digest('hex'),
      proposalDigest: createHash('sha256').update(proposal).digest('hex') };
    try {
      const preflight = await writer.preflight(scope);
      const grant = { ...scope, scopeVersion: 1, assurance: 'cooperative', targetDev: preflight.targetDev,
        targetIno: preflight.targetIno, metadataDigest: preflight.metadataDigest };
      grant.scopeDigest = cooperativeArchiveScopeDigest(scope, grant);
      await writer({ ...grant, content: proposal });
      const journalPath = path.join(parent, `.codex-archive-${scope.transactionId}`, 'journal.json');
      const journal = JSON.parse(await fsPromises.readFile(journalPath, 'utf8'));
      journal.relativePath = 'Project/other.md';
      await fsPromises.writeFile(journalPath, JSON.stringify(journal));
      await expect(writer.verify({ ...grant, baselineDigest: scope.expectedDigest }))
        .rejects.toThrow('cooperative-archive-verification-journal-invalid');
    } finally {
      await fsPromises.rm(root, { recursive: true, force: true });
    }
  });

  it('serializes two bindings that name the same target parent', async () => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'dsh-coop-lock-scope-'));
    const parent = path.join(root, 'Project');
    await fsPromises.mkdir(parent);
    const target = path.join(parent, 'proposal.md');
    const baseline = '# Baseline\n';
    const proposal = '# Proposal\n';
    await fsPromises.writeFile(target, baseline, { mode: 0o644 });
    const rootStat = await fsPromises.stat(root, { bigint: true });
    const makeStore = (bindingId) => ({ db: { prepare: () => ({ get: () => ({ root_dev: String(rootStat.dev), root_ino: String(rootStat.ino), binding_id: bindingId }) }) } });
    const makeWorkspace = (bindingId) => ({ getArchiveLocation: async () => ({ identityValid: true, bindingId, root }) });
    const held = new Set();
    const lockRunner = async (actualParent) => {
      if (held.has(path.resolve(actualParent))) throw new Error('cooperative-archive-write-conflict');
      held.add(path.resolve(actualParent));
      return async () => { held.delete(path.resolve(actualParent)); };
    };
    let announceCopy;
    const copyStarted = new Promise((resolve) => { announceCopy = resolve; });
    let unblockCopy;
    const copyGate = new Promise((resolve) => { unblockCopy = resolve; });
    let firstCopy = true;
    const metadataRunner = async (args) => {
      if (args[0] === 'inspect') return metadata;
      if (args[0] === 'copy') {
        if (path.resolve(args[1]) === path.resolve(target) && firstCopy) {
          firstCopy = false; announceCopy(); await copyGate;
        }
        await fsPromises.copyFile(args[1], args[2], fs.constants.COPYFILE_EXCL);
        return metadata;
      }
      throw new Error('unexpected metadata action');
    };
    const makeWriter = (bindingId) => createCooperativeArchiveMaintenanceWriter({ store: makeStore(bindingId),
      archiveWorkspace: makeWorkspace(bindingId), platform: 'linux', metadataRunner, lockRunner,
      syncDirectoryRunner: async () => {}, syncFileRunner: async () => {} });
    const first = makeWriter('binding-one');
    const second = makeWriter('binding-two');
    const makeScope = (bindingId) => ({ proposalId: randomUUID(), transactionId: randomUUID(), bindingId,
      rootDev: String(rootStat.dev), rootIno: String(rootStat.ino), relativePath: 'Project/proposal.md',
      expectedDigest: createHash('sha256').update(baseline).digest('hex'),
      proposalDigest: createHash('sha256').update(proposal).digest('hex') });
    const scopes = [makeScope('binding-one'), makeScope('binding-two')];
    try {
      const grants = await Promise.all([first, second].map(async (writer, index) => {
        const scope = scopes[index];
        const preflight = await writer.preflight(scope);
        const grant = { ...scope, scopeVersion: 1, assurance: 'cooperative', targetDev: preflight.targetDev,
          targetIno: preflight.targetIno, metadataDigest: preflight.metadataDigest };
        grant.scopeDigest = cooperativeArchiveScopeDigest(scope, grant);
        return grant;
      }));
      const writing = first({ ...grants[0], content: proposal });
      await copyStarted;
      await expect(second({ ...grants[1], content: proposal })).rejects.toThrow('cooperative-archive-write-conflict');
      unblockCopy();
      await writing;
    } finally {
      unblockCopy();
      await fsPromises.rm(root, { recursive: true, force: true });
    }
  });
});

describePosix('native archive writer POSIX primitive boundary', () => {
  it('runs the complete cooperative writer against native helper, lock, link and sync primitives', async () => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'dsh-posix-writer-e2e-'));
    const parent = path.join(root, 'Project');
    await fsPromises.mkdir(parent);
    const target = path.join(parent, 'proposal.md');
    const baseline = '# Native synthetic baseline\n';
    const proposal = '# Native synthetic proposal\n';
    const nextProposal = '# Native synthetic next proposal\n';
    await fsPromises.writeFile(target, baseline, { mode: 0o644 });
    const rootStat = await fsPromises.stat(root, { bigint: true });
    const bindingId = 'native-synthetic-binding';
    const store = { db: { prepare: () => ({ get: () => ({ root_dev: String(rootStat.dev),
      root_ino: String(rootStat.ino), binding_id: bindingId }) }) } };
    const archiveWorkspace = { getArchiveLocation: async () => ({ identityValid: true, bindingId, root }) };
    const writer = createCooperativeArchiveMaintenanceWriter({ store, archiveWorkspace });
    const makeScope = (body) => ({ proposalId: randomUUID(), transactionId: randomUUID(), bindingId,
      rootDev: String(rootStat.dev), rootIno: String(rootStat.ino), relativePath: 'Project/proposal.md',
      expectedDigest: createHash('sha256').update(baseline).digest('hex'),
      proposalDigest: createHash('sha256').update(body).digest('hex') });
    const makeGrant = async (scope) => {
      const preflight = await writer.preflight(scope);
      const grant = { ...scope, scopeVersion: 1, assurance: 'cooperative', targetDev: preflight.targetDev,
        targetIno: preflight.targetIno, metadataDigest: preflight.metadataDigest };
      grant.scopeDigest = cooperativeArchiveScopeDigest(scope, grant);
      return grant;
    };
    try {
      const grant = await makeGrant(makeScope(proposal));
      const receipt = await writer({ ...grant, content: proposal });
      expect(receipt).toMatchObject({ scopeVersion: 1, assurance: 'cooperative', scopeDigest: grant.scopeDigest,
        proposalId: grant.proposalId, transactionId: grant.transactionId, bindingId, rootDev: String(rootStat.dev),
        rootIno: String(rootStat.ino), relativePath: 'Project/proposal.md', baselineDigest: grant.expectedDigest,
        proposalDigest: grant.proposalDigest, originalTargetDev: grant.targetDev, originalTargetIno: grant.targetIno,
        metadataDigest: grant.metadataDigest });
      expect(await fsPromises.readFile(target, 'utf8')).toBe(proposal);
      const recovery = await writer.recover({ ...grant, baselineDigest: grant.expectedDigest });
      expect(recovery).toMatchObject({ scopeVersion: 1, assurance: 'cooperative', scopeDigest: grant.scopeDigest,
        proposalId: grant.proposalId, transactionId: grant.transactionId, bindingId, rootDev: String(rootStat.dev),
        rootIno: String(rootStat.ino), relativePath: 'Project/proposal.md', baselineDigest: grant.expectedDigest,
        proposalDigest: grant.proposalDigest, metadataDigest: grant.metadataDigest, recovered: true });
      expect(await fsPromises.readFile(target, 'utf8')).toBe(baseline);
      expect((await fsPromises.stat(target, { bigint: true })).nlink).toBe(1n);

      const nextGrant = await makeGrant(makeScope(nextProposal));
      const nextReceipt = await writer({ ...nextGrant, content: nextProposal });
      expect(nextReceipt).toMatchObject({ assurance: 'cooperative', scopeDigest: nextGrant.scopeDigest,
        proposalId: nextGrant.proposalId, transactionId: nextGrant.transactionId, bindingId,
        relativePath: 'Project/proposal.md', baselineDigest: nextGrant.expectedDigest,
        proposalDigest: nextGrant.proposalDigest, metadataDigest: nextGrant.metadataDigest });
      expect(await fsPromises.readFile(target, 'utf8')).toBe(nextProposal);
    } finally {
      await fsPromises.rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('runs the platform metadata inspect and independent copy helper on synthetic files', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-posix-metadata-harness-'));
    const helper = fileURLToPath(new URL('../src/host/native-archive-metadata.py', import.meta.url));
    const source = path.join(temp, 'source.md');
    const copy = path.join(temp, 'copy.md');
    try {
      fs.writeFileSync(source, '# synthetic metadata probe\n', { mode: 0o640 });
      const inspected = spawnSync('python3', [helper, 'inspect', source], { encoding: 'utf8', timeout: 10_000 });
      expect(inspected.error?.message ?? inspected.stderr).toBeFalsy();
      expect(inspected.status, inspected.stderr).toBe(0);
      const originalMetadata = JSON.parse(inspected.stdout);
      expect(originalMetadata).toMatchObject({ uid: expect.any(Number), gid: expect.any(Number),
        mode: expect.any(Number), flags: expect.any(Number), xattrs: expect.any(Object) });
      const copied = spawnSync('python3', [helper, 'copy', source, copy], { encoding: 'utf8', timeout: 15_000 });
      expect(copied.error?.message ?? copied.stderr).toBeFalsy();
      expect(copied.status, copied.stderr).toBe(0);
      expect(JSON.parse(copied.stdout)).toEqual(originalMetadata);
      expect(fs.readFileSync(copy)).toEqual(fs.readFileSync(source));
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }, 30_000);

  it('reproduces a same-UID name swap across exclusive rename', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-posix-native-harness-'));
    const source = fileURLToPath(new URL('./native-archive-writer-posix-race.c', import.meta.url));
    const binary = path.join(temp, 'native-archive-writer-posix-race');
    try {
      const args = ['-std=c11', '-Wall', '-Wextra', '-Werror', source, '-o', binary];
      if (process.platform === 'darwin') args.push('-Wno-deprecated-declarations', '-framework', 'Carbon');
      const compile = spawnSync('cc', args, {
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(compile.error?.message ?? compile.stderr).toBeFalsy();
      expect(compile.status, compile.stderr).toBe(0);

      const run = spawnSync(binary, [], { encoding: 'utf8', timeout: 10_000 });
      expect(run.error?.message ?? run.stderr).toBeFalsy();
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain('rename_noreplace=PASS');
      expect(run.stdout).toContain('rename_noreplace_conflict=PASS EEXIST both_inodes_unchanged');
      expect(run.stdout).toMatch(/swap_actor_uid=(\d+) parent_uid=\1/);
      expect(run.stdout).toContain('conditional_unlink=UNAVAILABLE');
      expect(run.stdout).toContain('result=PASS deterministic same-uid pathname race reproduced');
      if (process.platform === 'linux') expect(run.stdout).toContain('fd_hardlink=PASS same_inode');
      else {
        expect(run.stdout).toContain('fd_hardlink=UNAVAILABLE');
        expect(run.stdout).toMatch(/^fsref_rename=OBSERVED /m);
        expect(run.stdout).toMatch(/^fsref_existing_conflict=(PASS|OBSERVED) /m);
      }
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }, 45_000);
});
