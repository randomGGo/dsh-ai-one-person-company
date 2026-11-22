import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeRelPath, LISTED_ONLY_TOP_DIRS } from '../../../../src/main/archive/guard.ts';

const MAX_BYTES = 512 * 1024;
const SCOPE_VERSION = 1;
const HELPER = fileURLToPath(new URL('./native-archive-metadata.py', import.meta.url));
const digest = (value) => createHash('sha256').update(value).digest('hex');
const jsonDigest = (value) => digest(JSON.stringify(value));
const validHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validId = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const supportedPlatform = (platform) => platform === 'linux' || platform === 'darwin';

function exactRelativePath(value) {
  if (typeof value !== 'string' || value.includes('\\') || value.includes('\n') || value.includes('\r')) throw new Error('cooperative-archive-path-invalid');
  let normalized;
  try { normalized = normalizeRelPath(value); } catch { throw new Error('cooperative-archive-path-invalid'); }
  if (normalized !== value || !/\.md$/i.test(value) || LISTED_ONLY_TOP_DIRS.has(value.split('/')[0])) throw new Error('cooperative-archive-path-denied');
  return value;
}

function scopeFor(input) {
  const scope = { scopeVersion: SCOPE_VERSION, assurance: 'cooperative', proposalId: input.proposalId,
    bindingId: input.bindingId, rootDev: String(input.rootDev), rootIno: String(input.rootIno),
    transactionId: input.transactionId, relativePath: exactRelativePath(input.relativePath),
    baselineDigest: input.expectedDigest, proposalDigest: input.proposalDigest };
  if (!validId(scope.proposalId) || !validId(scope.transactionId) || !scope.bindingId
    || !validHash(scope.baselineDigest) || !validHash(scope.proposalDigest)) {
    throw new Error('cooperative-archive-scope-invalid');
  }
  return scope;
}

function grantScopeDigest(scope, details) {
  return jsonDigest({ ...scope, targetDev: details.targetDev, targetIno: details.targetIno, metadataDigest: details.metadataDigest });
}

function runMetadata(args, { platform, helper = HELPER, python = 'python3' }) {
  return new Promise((resolve, reject) => {
    if (!supportedPlatform(platform)) return reject(new Error('cooperative-archive-platform-unsupported'));
    const child = spawn(python, [helper, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, LC_ALL: 'C' } });
    let stdout = '', stderr = '';
    const timeout = setTimeout(() => { child.kill(); }, 10000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (part) => { stdout += part; if (stdout.length > 1024 * 1024) child.kill(); });
    child.stderr.on('data', (part) => { stderr += part; if (stderr.length > 4096) child.kill(); });
    child.once('error', () => { clearTimeout(timeout); reject(new Error('cooperative-archive-metadata-helper-unavailable')); });
    child.once('close', (code) => {
      clearTimeout(timeout);
      if (code !== 0 || stdout.length > 1024 * 1024) return reject(new Error(stderr.trim() || 'cooperative-archive-metadata-failed'));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('cooperative-archive-metadata-invalid')); }
    });
  });
}

async function statRegular(filePath, code) {
  const stat = await fs.lstat(filePath, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(code);
  return stat;
}

async function checkedRoot(store, archiveWorkspace, bindingId) {
  const location = await archiveWorkspace.getArchiveLocation();
  const pinned = store.db.prepare('SELECT root_dev,root_ino,binding_id FROM archive_workspace_location WHERE id=1').get();
  if (!location?.identityValid || location.bindingId !== bindingId || !pinned || pinned.binding_id !== bindingId
    || !pinned.root_dev || !pinned.root_ino) throw new Error('cooperative-archive-binding-invalid');
  const root = await fs.lstat(location.root, { bigint: true });
  if (!root.isDirectory() || root.isSymbolicLink() || String(root.dev) !== pinned.root_dev || String(root.ino) !== pinned.root_ino) {
    throw new Error('cooperative-archive-root-invalid');
  }
  return { ...location, rootDev: pinned.root_dev, rootIno: pinned.root_ino };
}

async function targetPaths(location, relativePath) {
  const parts = relativePath.split('/');
  let parent = location.root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    const stat = await fs.lstat(parent, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('cooperative-archive-path-component-invalid');
  }
  return { parent, target: path.join(parent, parts.at(-1)), leaf: parts.at(-1) };
}

async function hashFile(filePath) { return digest(await fs.readFile(filePath)); }

async function syncFile(filePath) {
  const handle = await fs.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function syncDirectory(directory) {
  const handle = await fs.open(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function metadataCopy(source, destination, runHelper) {
  return runHelper(['copy', source, destination]);
}

async function lockFor(parent, { platform, helper = HELPER, python = 'python3' }) {
  const lockPath = path.join(parent, '.codex-archive-cooperative.lock');
  const reservation = await fs.open(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  const stat = await reservation.stat({ bigint: true });
  await reservation.close();
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o022n) !== 0n
    || stat.nlink !== 1n || (typeof process.getuid === 'function' && stat.uid !== BigInt(process.getuid()))) throw new Error('cooperative-archive-lock-invalid');
  if (!supportedPlatform(platform)) throw new Error('cooperative-archive-lock-unavailable');
  const child = spawn(python, [helper, 'lock', lockPath], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, LC_ALL: 'C' } });
  let ready = '', stderr = '';
  let settled = false;
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (part) => { ready += part; });
  child.stderr.on('data', (part) => { stderr += part; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error('cooperative-archive-lock-timeout'));
    }, 8000);
    child.once('error', () => { settled = true; clearTimeout(timer); reject(new Error('cooperative-archive-lock-unavailable')); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error(code === 0 ? 'cooperative-archive-lock-unavailable' : 'cooperative-archive-write-conflict'));
    });
    const check = () => {
      if (settled) return;
      if (ready.includes('READY\n')) { settled = true; clearTimeout(timer); resolve(); }
      else if (ready.length > 64 || stderr.length > 4096) { settled = true; clearTimeout(timer); reject(new Error('cooperative-archive-lock-invalid')); }
      else setImmediate(check);
    };
    check();
  });
  return { child, lockPath, closed };
}

async function releaseLock(lock) {
  lock.child.stdin.end();
  const code = await lock.closed;
  if (code !== 0) throw new Error('cooperative-archive-lock-release-failed');
}

export function createCooperativeArchiveMaintenanceWriter({ store, archiveWorkspace, platform = process.platform,
  helper = HELPER, python = 'python3', metadataRunner = null, lockRunner = null,
  syncDirectoryRunner = syncDirectory, syncFileRunner = syncFile } = {}) {
  if (!store?.db || typeof store.db.prepare !== 'function' || typeof archiveWorkspace?.getArchiveLocation !== 'function') {
    throw new Error('cooperative-archive-writer-dependencies-invalid');
  }
  const runHelper = metadataRunner ?? ((args) => runMetadata(args, { platform, helper, python }));
  const acquireLock = lockRunner ?? (async (parent, scope) => {
    const held = await lockFor(parent, { platform, helper, python });
    return () => releaseLock(held);
  });

  async function preflight(input) {
    if (!supportedPlatform(platform)) throw new Error('cooperative-archive-platform-unsupported');
    const scope = scopeFor(input);
    const location = await checkedRoot(store, archiveWorkspace, scope.bindingId);
    if (location.rootDev !== scope.rootDev || location.rootIno !== scope.rootIno) throw new Error('cooperative-archive-root-changed');
    const { parent, target } = await targetPaths(location, scope.relativePath);
    const targetStat = await statRegular(target, 'cooperative-archive-target-invalid');
    if (targetStat.nlink !== 1n) throw new Error('cooperative-archive-target-linked');
    if (await hashFile(target) !== scope.baselineDigest) throw new Error('cooperative-archive-baseline-conflict');
    const metadata = await runHelper(['inspect', target]);
    const metadataDigest = jsonDigest(metadata);
    const source = path.join(parent, `.codex-archive-probe-${randomUUID()}`);
    const linked = `${source}.link`, occupied = `${source}.occupied`, copyProbe = `${source}.copy`;
    let sourceCreated = false, linkCreated = false, occupiedCreated = false, copyCreated = false;
    try {
      const releaseProbeLock = await acquireLock(parent, scope);
      await releaseProbeLock();
      const handle = await fs.open(source, 'wx', 0o600); sourceCreated = true;
      await handle.writeFile('probe\n'); await handle.sync(); await handle.close();
      const sourceMetadata = await runHelper(['inspect', source]);
      copyCreated = true; await runHelper(['copy', source, copyProbe]);
      if (jsonDigest(await runHelper(['inspect', copyProbe])) !== jsonDigest(sourceMetadata)
        || await hashFile(copyProbe) !== await hashFile(source)) throw new Error('cooperative-archive-metadata-helper-unverified');
      await fs.link(source, linked); linkCreated = true;
      const [a, b] = await Promise.all([fs.lstat(source, { bigint: true }), fs.lstat(linked, { bigint: true })]);
      if (a.dev !== b.dev || a.ino !== b.ino) throw new Error('cooperative-archive-hardlink-identity-invalid');
      const marker = await fs.open(occupied, 'wx', 0o600); occupiedCreated = true; await marker.close();
      const before = await fs.lstat(occupied, { bigint: true });
      try { await fs.link(source, occupied); throw new Error('cooperative-archive-noreplace-overwrote'); }
      catch (error) { if (error.message === 'cooperative-archive-noreplace-overwrote' || error.code !== 'EEXIST') throw error; }
      const after = await fs.lstat(occupied, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino) throw new Error('cooperative-archive-noreplace-conflict-invalid');
      return { ...scope, rootDev: location.rootDev, rootIno: location.rootIno,
        targetDev: String(targetStat.dev), targetIno: String(targetStat.ino), metadataDigest, noReplaceVerified: true };
    } finally {
      let cleanupError = null;
      for (const [file, exists] of [[linked, linkCreated], [occupied, occupiedCreated], [copyProbe, copyCreated], [source, sourceCreated]]) {
        if (!exists) continue;
        try { await fs.unlink(file); } catch (error) { cleanupError ??= error; }
      }
      try { await syncDirectoryRunner(parent); } catch (error) { cleanupError ??= error; }
      if (cleanupError) throw new Error('cooperative-archive-preflight-cleanup-failed');
    }
  }

  async function write(input) {
    if (input?.assurance !== 'cooperative' || input.scopeVersion !== SCOPE_VERSION
      || !validHash(input.scopeDigest) || !validHash(input.proposalDigest) || typeof input.content !== 'string'
      || Buffer.byteLength(input.content, 'utf8') > MAX_BYTES || digest(Buffer.from(input.content, 'utf8')) !== input.proposalDigest) {
      throw new Error('cooperative-archive-input-invalid');
    }
    const verified = await preflight(input);
    const scope = scopeFor(input);
    if (grantScopeDigest(scope, verified) !== input.scopeDigest || verified.targetDev !== input.targetDev || verified.targetIno !== input.targetIno
      || verified.metadataDigest !== input.metadataDigest) throw new Error('cooperative-archive-grant-scope-changed');
    const location = await checkedRoot(store, archiveWorkspace, scope.bindingId);
    const { parent, target } = await targetPaths(location, scope.relativePath);
    const release = await acquireLock(parent, scope);
    const txDir = path.join(parent, `.codex-archive-${scope.transactionId}`);
    const stage = path.join(txDir, 'stage.md');
    const backup = path.join(txDir, 'original.md');
    const journal = path.join(txDir, 'journal.json');
    try {
      await fs.mkdir(txDir, { mode: 0o700 });
      await syncDirectoryRunner(parent);
      const before = await statRegular(target, 'cooperative-archive-target-invalid');
      if (before.nlink !== 1n || String(before.dev) !== verified.targetDev || String(before.ino) !== verified.targetIno
        || await hashFile(target) !== scope.baselineDigest) throw new Error('cooperative-archive-baseline-conflict');
      const metadata = await runHelper(['inspect', target]);
      if (jsonDigest(metadata) !== verified.metadataDigest) throw new Error('cooperative-archive-metadata-changed');
      const backupMetadata = await metadataCopy(target, backup, runHelper);
      if (jsonDigest(backupMetadata) !== verified.metadataDigest) throw new Error('cooperative-archive-backup-metadata-invalid');
      if (await hashFile(backup) !== scope.baselineDigest) throw new Error('cooperative-archive-backup-invalid');
      await syncFileRunner(backup);
      const stageMetadata = await metadataCopy(target, stage, runHelper);
      if (jsonDigest(stageMetadata) !== verified.metadataDigest) throw new Error('cooperative-archive-stage-metadata-invalid');
      const stageHandle = await fs.open(stage, 'r+');
      try { await stageHandle.truncate(0); await stageHandle.writeFile(input.content, 'utf8'); await stageHandle.sync(); } finally { await stageHandle.close(); }
      await syncDirectoryRunner(txDir);
      if (await hashFile(stage) !== scope.proposalDigest || jsonDigest(await runHelper(['inspect', stage])) !== verified.metadataDigest) {
        throw new Error('cooperative-archive-stage-invalid');
      }
      const backupStat = await statRegular(backup, 'cooperative-archive-backup-invalid');
      const stageStat = await statRegular(stage, 'cooperative-archive-stage-invalid');
      if (backupStat.nlink !== 1n || stageStat.nlink !== 1n || backupStat.dev !== before.dev || stageStat.dev !== before.dev) {
        throw new Error('cooperative-archive-artifact-identity-invalid');
      }
      const record = { ...scope, scopeDigest: input.scopeDigest, targetDev: verified.targetDev, targetIno: verified.targetIno,
        metadataDigest: verified.metadataDigest, backupDev: String(backupStat.dev), backupIno: String(backupStat.ino),
        stageDev: String(stageStat.dev), stageIno: String(stageStat.ino), phase: 'prepared' };
      const journalHandle = await fs.open(journal, 'wx', 0o600);
      try { await journalHandle.writeFile(JSON.stringify(record)); await journalHandle.sync(); } finally { await journalHandle.close(); }
      await syncDirectoryRunner(txDir);
      await syncDirectoryRunner(parent);
      const finalTarget = await statRegular(target, 'cooperative-archive-target-invalid');
      if (finalTarget.nlink !== 1n || String(finalTarget.dev) !== verified.targetDev || String(finalTarget.ino) !== verified.targetIno
        || await hashFile(target) !== scope.baselineDigest
        || jsonDigest(await runHelper(['inspect', target])) !== verified.metadataDigest) throw new Error('cooperative-archive-baseline-conflict');
      await fs.unlink(target);
      await syncDirectoryRunner(parent);
      await fs.link(stage, target);
      await syncDirectoryRunner(parent);
      const published = await statRegular(target, 'cooperative-archive-publish-invalid');
      if (String(published.dev) !== record.stageDev || String(published.ino) !== record.stageIno
        || published.nlink !== 2n
        || await hashFile(target) !== scope.proposalDigest || jsonDigest(await runHelper(['inspect', target])) !== verified.metadataDigest) {
        throw new Error('cooperative-archive-readback-mismatch');
      }
      await fs.unlink(stage);
      await syncDirectoryRunner(txDir);
      const finalPublished = await statRegular(target, 'cooperative-archive-publish-invalid');
      if (finalPublished.nlink !== 1n || String(finalPublished.dev) !== record.stageDev || String(finalPublished.ino) !== record.stageIno) {
        throw new Error('cooperative-archive-publish-identity-invalid');
      }
      return { ...scope, scopeDigest: input.scopeDigest, relativePath: scope.relativePath,
        originalTargetDev: record.targetDev, originalTargetIno: record.targetIno,
        publishedDev: record.stageDev, publishedIno: record.stageIno, metadataDigest: verified.metadataDigest };
    } finally { await release(); }
  }

  write.preflight = preflight;
  write.verify = async (input) => {
    if (input?.assurance !== 'cooperative' || input.scopeVersion !== SCOPE_VERSION || !validHash(input.scopeDigest)) {
      throw new Error('cooperative-archive-verification-scope-invalid');
    }
    const scope = scopeFor({ ...input, expectedDigest: input.baselineDigest });
    if (grantScopeDigest(scope, input) !== input.scopeDigest) throw new Error('cooperative-archive-grant-scope-changed');
    const location = await checkedRoot(store, archiveWorkspace, scope.bindingId);
    if (location.rootDev !== scope.rootDev || location.rootIno !== scope.rootIno) throw new Error('cooperative-archive-root-changed');
    const { parent, target } = await targetPaths(location, scope.relativePath);
    const txDir = path.join(parent, `.codex-archive-${scope.transactionId}`);
    const journal = JSON.parse(await fs.readFile(path.join(txDir, 'journal.json'), 'utf8'));
    for (const key of ['scopeVersion', 'assurance', 'scopeDigest', 'proposalId', 'transactionId', 'bindingId', 'rootDev', 'rootIno', 'relativePath', 'baselineDigest',
      'proposalDigest', 'metadataDigest', 'targetDev', 'targetIno']) {
      const expected = key === 'metadataDigest' ? input.metadataDigest : key === 'targetDev' ? input.targetDev
        : key === 'targetIno' ? input.targetIno : key === 'scopeDigest' ? input.scopeDigest : scope[key];
      if (journal[key] !== expected) throw new Error('cooperative-archive-verification-journal-invalid');
    }
    if (journal.phase !== 'prepared' || !['backupDev', 'backupIno', 'stageDev', 'stageIno'].every((key) =>
      typeof journal[key] === 'string' && /^\d+$/.test(journal[key]))) {
      throw new Error('cooperative-archive-verification-journal-invalid');
    }
    const published = await statRegular(target, 'cooperative-archive-verification-target-invalid');
    if (String(published.dev) !== journal.stageDev || String(published.ino) !== journal.stageIno
      || await hashFile(target) !== scope.proposalDigest
      || jsonDigest(await runHelper(['inspect', target])) !== input.metadataDigest) throw new Error('cooperative-archive-verification-readback-invalid');
    return { ...scope, assurance: 'cooperative', scopeVersion: SCOPE_VERSION, scopeDigest: input.scopeDigest,
      relativePath: scope.relativePath, metadataDigest: input.metadataDigest,
      publishedDev: String(published.dev), publishedIno: String(published.ino), verified: true };
  };
  write.recover = async (input) => {
    if (input?.assurance !== 'cooperative' || input.scopeVersion !== SCOPE_VERSION || !validHash(input.scopeDigest)) {
      throw new Error('cooperative-archive-recovery-scope-invalid');
    }
    const scope = scopeFor({ ...input, expectedDigest: input.baselineDigest });
    if (grantScopeDigest(scope, input) !== input.scopeDigest) throw new Error('cooperative-archive-grant-scope-changed');
    const location = await checkedRoot(store, archiveWorkspace, scope.bindingId);
    if (location.rootDev !== scope.rootDev || location.rootIno !== scope.rootIno) throw new Error('cooperative-archive-root-changed');
    const { parent, target } = await targetPaths(location, scope.relativePath);
    const release = await acquireLock(parent, scope);
    const txDir = path.join(parent, `.codex-archive-${scope.transactionId}`);
    const backup = path.join(txDir, 'original.md');
    const stage = path.join(txDir, 'stage.md');
    const journal = path.join(txDir, 'journal.json');
    try {
      let journalText;
      try { journalText = await fs.readFile(journal, 'utf8'); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const current = await statRegular(target, 'cooperative-archive-recovery-target-invalid');
        if (String(current.dev) !== input.targetDev || String(current.ino) !== input.targetIno
          || current.nlink !== 1n || await hashFile(target) !== scope.baselineDigest
          || jsonDigest(await runHelper(['inspect', target])) !== input.metadataDigest) {
          throw new Error('cooperative-archive-recovery-journalless-baseline-conflict');
        }
        return { ...scope, scopeDigest: input.scopeDigest, metadataDigest: input.metadataDigest,
          recovered: true, baselineVerified: true, artifactsRetained: true };
      }
      const record = JSON.parse(journalText);
      if (record.phase !== 'prepared') throw new Error('cooperative-archive-journal-phase-invalid');
      for (const key of ['scopeVersion', 'assurance', 'scopeDigest', 'proposalId', 'transactionId', 'bindingId', 'rootDev', 'rootIno', 'relativePath', 'baselineDigest',
        'proposalDigest', 'metadataDigest', 'targetDev', 'targetIno']) {
        if (record[key] !== (key === 'metadataDigest' ? input.metadataDigest : key === 'targetDev' ? input.targetDev
          : key === 'targetIno' ? input.targetIno : key === 'scopeDigest' ? input.scopeDigest : scope[key])) {
          throw new Error('cooperative-archive-journal-binding-conflict');
        }
      }
      for (const key of ['backupDev', 'backupIno', 'stageDev', 'stageIno']) {
        if (typeof record[key] !== 'string' || !/^\d+$/.test(record[key])) throw new Error('cooperative-archive-journal-binding-conflict');
      }
      let backupStat = null;
      try { backupStat = await statRegular(backup, 'cooperative-archive-recovery-backup-invalid'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (backupStat && (String(backupStat.dev) !== record.backupDev || String(backupStat.ino) !== record.backupIno
        || (backupStat.nlink !== 1n && backupStat.nlink !== 2n)
        || await hashFile(backup) !== scope.baselineDigest || jsonDigest(await runHelper(['inspect', backup])) !== record.metadataDigest)) {
        throw new Error('cooperative-archive-recovery-backup-invalid');
      }
      let current = null;
      try { current = await statRegular(target, 'cooperative-archive-recovery-target-invalid'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!current && (!backupStat || backupStat.nlink !== 1n)) throw new Error('cooperative-archive-recovery-backup-invalid');
      if (current) {
        const currentDigest = await hashFile(target);
        const sameOriginal = String(current.dev) === record.targetDev && String(current.ino) === record.targetIno;
        const sameBackup = String(current.dev) === record.backupDev && String(current.ino) === record.backupIno
          && (current.nlink === 1n || (current.nlink === 2n && backupStat !== null)) && currentDigest === scope.baselineDigest;
        const sameProposal = String(current.dev) === record.stageDev && String(current.ino) === record.stageIno
          && (current.nlink === 1n || current.nlink === 2n)
          && currentDigest === scope.proposalDigest;
        if (!sameOriginal && !sameBackup && !sameProposal) throw new Error('cooperative-archive-recovery-target-conflict');
        if ((sameOriginal || sameBackup) && currentDigest === scope.baselineDigest) {
          if (jsonDigest(await runHelper(['inspect', target])) !== record.metadataDigest) throw new Error('cooperative-archive-recovery-metadata-conflict');
          if (sameBackup && backupStat) { await fs.unlink(backup); await syncDirectoryRunner(txDir); }
          return { ...scope, scopeDigest: input.scopeDigest, metadataDigest: input.metadataDigest, recovered: true };
        }
        if (!sameProposal) throw new Error('cooperative-archive-recovery-target-conflict');
        if (jsonDigest(await runHelper(['inspect', target])) !== record.metadataDigest) {
          throw new Error('cooperative-archive-recovery-metadata-conflict');
        }
        if (!backupStat || backupStat.nlink !== 1n) throw new Error('cooperative-archive-recovery-backup-invalid');
        const restoreBackup = await statRegular(backup, 'cooperative-archive-recovery-backup-invalid');
        if (String(restoreBackup.dev) !== record.backupDev || String(restoreBackup.ino) !== record.backupIno
          || restoreBackup.nlink !== 1n) throw new Error('cooperative-archive-recovery-backup-invalid');
        await fs.unlink(target);
        await syncDirectoryRunner(parent);
      }
      await fs.link(backup, target);
      await syncDirectoryRunner(parent);
      const restored = await statRegular(target, 'cooperative-archive-recovery-readback-invalid');
      if (String(restored.dev) !== record.backupDev || String(restored.ino) !== record.backupIno || restored.nlink !== 2n
        || await hashFile(target) !== scope.baselineDigest || jsonDigest(await runHelper(['inspect', target])) !== record.metadataDigest) {
        throw new Error('cooperative-archive-recovery-readback-mismatch');
      }
      await fs.unlink(backup);
      await syncDirectoryRunner(txDir);
      const restoredUnique = await statRegular(target, 'cooperative-archive-recovery-readback-invalid');
      if (String(restoredUnique.dev) !== record.backupDev || String(restoredUnique.ino) !== record.backupIno || restoredUnique.nlink !== 1n) {
        throw new Error('cooperative-archive-recovery-link-count-invalid');
      }
      try {
        const stageStat = await fs.lstat(stage, { bigint: true });
        if (String(stageStat.dev) === record.stageDev && String(stageStat.ino) === record.stageIno) {
          await fs.unlink(stage);
          await syncDirectoryRunner(txDir);
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      return { ...scope, scopeDigest: input.scopeDigest, metadataDigest: input.metadataDigest, recovered: true };
    } finally { await release(); }
  };
  write.assurance = 'cooperative';
  write.scopeVersion = SCOPE_VERSION;
  return write;
}

export const cooperativeArchiveScopeDigest = (input, details) => grantScopeDigest(scopeFor(input), details);
