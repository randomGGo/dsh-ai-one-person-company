import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { SyntheticArchiveDrillService } from '../src/host/synthetic-archive-drill.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { syntheticArchiveDrillConfirmationInput, syntheticArchiveDrillReviewInput } from '../src/client/schemas.mjs';
import { SyntheticArchiveDrillPanel } from '../src/preview/DevelopmentAcceptancePage.jsx';
import {
  SYNTHETIC_ARCHIVE_BASELINE,
  SYNTHETIC_ARCHIVE_BASELINE_SHA256,
  SYNTHETIC_ARCHIVE_PROPOSAL,
  SYNTHETIC_ARCHIVE_PROPOSAL_SHA256,
  syntheticArchiveDiff,
} from '../src/shared/synthetic-archive-drill.mjs';

const temporary = [];
const services = [];
const stores = [];

function tempRoot() {
  const parent = fs.realpathSync(os.tmpdir());
  const prefix = 'dsh-archive-drill-test-';
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  const real = fs.realpathSync(dir);
  if (real !== dir || path.dirname(real) !== parent || !path.basename(real).startsWith(prefix)) throw new Error('unsafe-synthetic-test-root');
  temporary.push({ path: dir, real, parent, prefix });
  return dir;
}

function openDrill(options = {}) {
  const root = tempRoot();
  const service = new SyntheticArchiveDrillService({ tempRoot: root, ...options });
  services.push(service);
  const drill = service.start();
  return { root, service, drill, internals: service.sessions.get(drill.id) };
}

function ownerService(store, kind = 'owner') {
  class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
  const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
  return new Service({ invocation: { peer: { principal: { kind } } } }, store, {});
}

const digest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const confirmation = (drill) => ({ id: drill.id, proposalDigest: drill.proposalDigest, confirmed: true });

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const service of services.splice(0)) service.close();
  for (const item of temporary.splice(0)) {
    const stat = fs.lstatSync(item.path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(item.path) !== item.real
      || path.dirname(item.real) !== item.parent || !path.basename(item.real).startsWith(item.prefix)) throw new Error('unsafe-synthetic-test-cleanup-target');
    fs.rmSync(item.real, { recursive: true, force: true });
  }
});

describe('synthetic archive write-back drill', () => {
  it('binds fixed sample digests to actual UTF-8 bytes and renders the exact append diff', () => {
    expect(digest(SYNTHETIC_ARCHIVE_BASELINE)).toBe(SYNTHETIC_ARCHIVE_BASELINE_SHA256);
    expect(digest(SYNTHETIC_ARCHIVE_PROPOSAL)).toBe(SYNTHETIC_ARCHIVE_PROPOSAL_SHA256);
    expect(syntheticArchiveDiff()).toContain('--- a/sample.md\n+++ b/sample.md');
    expect(syntheticArchiveDiff()).toContain('+## 本次候选变更');
    expect(syntheticArchiveDiff()).toContain('+- 说明：固定合成文本，不对应任何真实档案。');
  });

  it('requires synthetic review before confirmation, writes a backup, reads back exact bytes, and conflict-protects rollback', () => {
    const { service, drill, internals } = openDrill();
    const sample = internals.samplePath;
    expect(fs.readFileSync(sample, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
    expect(digest(fs.readFileSync(sample, 'utf8'))).toBe(drill.baselineDigest);
    expect(() => service.confirm(confirmation(drill))).toThrow('archive-drill-review-required');
    expect(() => service.review({ id: drill.id, proposalDigest: '0'.repeat(64) })).toThrow('archive-drill-proposal-stale');

    const reviewed = service.review({ id: drill.id, proposalDigest: drill.proposalDigest });
    expect(reviewed.review).toMatchObject({ status: 'synthetic_review_only', proposalDigest: drill.proposalDigest });
    expect(reviewed.review.note).toContain('不是独立真人复核或正式批准');
    expect(() => service.confirm({ ...confirmation(drill), confirmed: false })).toThrow('archive-drill-user-confirmation-required');
    expect(fs.readFileSync(sample, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);

    const written = service.confirm(confirmation(drill));
    expect(written).toMatchObject({ status: 'written', backupDigest: drill.baselineDigest, writtenDigest: drill.proposalDigest });
    expect(fs.readFileSync(path.join(internals.sampleDir, 'backup.md'), 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
    expect(fs.readFileSync(sample, 'utf8')).toBe(SYNTHETIC_ARCHIVE_PROPOSAL);
    expect(digest(fs.readFileSync(sample, 'utf8'))).toBe(written.writtenDigest);
    expect(service.confirm(confirmation(drill))).toEqual(written);
    expect(() => service.start()).toThrow('archive-drill-must-rollback-before-restart');
    expect(() => service.rollback({ ...confirmation(drill), confirmed: false })).toThrow('archive-drill-rollback-confirmation-required');

    const rolledBack = service.rollback(confirmation(drill));
    expect(rolledBack).toMatchObject({ status: 'rolled_back', rollbackDigest: drill.baselineDigest, backupDigest: drill.baselineDigest });
    expect(fs.readFileSync(sample, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
    expect(digest(fs.readFileSync(sample, 'utf8'))).toBe(rolledBack.rollbackDigest);
    expect(service.rollback(confirmation(drill))).toEqual(rolledBack);
    fs.writeFileSync(sample, '# 被修改的合成内容\n', 'utf8');
    expect(() => service.rollback(confirmation(drill))).toThrow('archive-drill-current-content-changed');
  });

  it('rejects baseline and path redirection conflicts without reading or changing a synthetic sentinel', () => {
    const { root, service, drill, internals } = openDrill();
    fs.writeFileSync(internals.samplePath, '# 基线已变化\n', 'utf8');
    expect(() => service.review({ id: drill.id, proposalDigest: drill.proposalDigest })).toThrow('archive-drill-baseline-conflict');

    const redirected = openDrill();
    const sentinelDir = path.join(redirected.root, 'sentinel');
    fs.mkdirSync(sentinelDir);
    const sentinel = path.join(sentinelDir, 'sample.md');
    fs.writeFileSync(sentinel, 'synthetic sentinel\n', 'utf8');
    const sentinelDigest = digest(fs.readFileSync(sentinel, 'utf8'));
    fs.unlinkSync(redirected.internals.samplePath);
    fs.rmdirSync(redirected.internals.sampleDir);
    try {
      fs.symlinkSync(sentinelDir, redirected.internals.sampleDir, 'junction');
      expect(() => redirected.service.review({ id: redirected.drill.id, proposalDigest: redirected.drill.proposalDigest })).toThrow('archive-drill-path-conflict');
      fs.rmdirSync(redirected.internals.sampleDir);
    } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error?.code)) throw error;
      fs.mkdirSync(redirected.internals.sampleDir);
      fs.linkSync(sentinel, redirected.internals.samplePath);
      expect(() => redirected.service.review({ id: redirected.drill.id, proposalDigest: redirected.drill.proposalDigest })).toThrow('archive-drill-file-identity-conflict');
      fs.unlinkSync(redirected.internals.samplePath);
    }
    expect(digest(fs.readFileSync(sentinel, 'utf8'))).toBe(sentinelDigest);
  });

  it('rejects a replacement sample directory even when the original sample and backup files are moved into it', () => {
    const { service, drill, internals } = openDrill();
    service.review({ id: drill.id, proposalDigest: drill.proposalDigest });
    service.confirm(confirmation(drill));
    const sampleBefore = fs.statSync(internals.samplePath, { bigint: true });
    const backupPath = path.join(internals.sampleDir, 'backup.md');
    const backupBefore = fs.statSync(backupPath, { bigint: true });
    const movedDirectory = path.join(internals.root, 'sample-original');
    fs.renameSync(internals.sampleDir, movedDirectory);
    fs.mkdirSync(internals.sampleDir);
    fs.renameSync(path.join(movedDirectory, 'sample.md'), internals.samplePath);
    fs.renameSync(path.join(movedDirectory, 'backup.md'), backupPath);

    expect(fs.statSync(internals.samplePath, { bigint: true }).ino).toBe(sampleBefore.ino);
    expect(fs.statSync(backupPath, { bigint: true }).ino).toBe(backupBefore.ino);
    expect(() => service.rollback(confirmation(drill))).toThrow('archive-drill-path-conflict');
    service.close();
    expect(fs.readFileSync(internals.samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_PROPOSAL);
    expect(fs.readFileSync(backupPath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
  });

  it('rejects a replacement root before the first write even when the original sample directory is moved beneath it', () => {
    const { service, drill, internals } = openDrill();
    service.review({ id: drill.id, proposalDigest: drill.proposalDigest });
    const sampleBefore = fs.statSync(internals.samplePath, { bigint: true });
    const movedRoot = path.join(path.dirname(internals.root), 'archive-drill-original-root');
    fs.renameSync(internals.root, movedRoot);
    fs.mkdirSync(internals.root);
    fs.renameSync(path.join(movedRoot, 'sample'), internals.sampleDir);

    const sampleAfter = fs.statSync(internals.samplePath, { bigint: true });
    expect(sampleAfter.ino).toBe(sampleBefore.ino);
    expect(fs.readFileSync(internals.samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
    expect(() => service.confirm(confirmation(drill))).toThrow('archive-drill-path-conflict');
    expect(fs.existsSync(path.join(internals.sampleDir, 'backup.md'))).toBe(false);
    service.close();
    expect(fs.readFileSync(internals.samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
  });

  it('keeps rename failures retryable and only completes failed rollback readback after matching baseline verification', () => {
    let failWriteRename = true;
    let failRollbackRename = true;
    let failRollbackReadback = true;
    const { service, drill, internals } = openDrill({
      renameHook({ source, destination }) {
        if (source.endsWith('proposal.next') && failWriteRename) { failWriteRename = false; throw new Error('synthetic rename failure'); }
        if (source.endsWith('rollback.next') && failRollbackRename) { failRollbackRename = false; throw new Error('synthetic rollback rename failure'); }
        fs.renameSync(source, destination);
      },
      readbackHook({ text, purpose }) {
        if (purpose === 'rollback' && failRollbackReadback) { failRollbackReadback = false; return 'readback mismatch'; }
        return text;
      },
    });
    service.review({ id: drill.id, proposalDigest: drill.proposalDigest });
    const failedWrite = service.confirm(confirmation(drill));
    expect(failedWrite.status).toBe('write_failed');
    expect(failedWrite.writeError).toContain('样例仍是原基线');
    expect(failedWrite.backupDigest).toBe(drill.baselineDigest);
    expect(fs.readFileSync(internals.samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
    const written = service.confirm(confirmation(drill));
    expect(written.status).toBe('written');

    expect(() => service.rollback(confirmation(drill))).toThrow('synthetic rollback rename failure');
    const rolledBack = service.rollback(confirmation(drill));
    expect(rolledBack.status).toBe('rollback_readback_failed');
    const identityAfterWriteBack = service.sessions.get(drill.id).sampleIdentity;
    const retried = service.rollback(confirmation(drill));
    expect(retried.status).toBe('rolled_back');
    expect(service.sessions.get(drill.id).sampleIdentity).toEqual(identityAfterWriteBack);
    expect(fs.readFileSync(internals.samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
  });

  it('reconciles proposal rename success followed by a thrown hook only through the registered stage identity', () => {
    let throwAfterProposalCommit = true;
    const { service, drill, internals } = openDrill({
      renameHook({ source, destination }) {
        fs.renameSync(source, destination);
        if (source.endsWith('proposal.next') && throwAfterProposalCommit) {
          throwAfterProposalCommit = false;
          throw new Error('synthetic post-rename uncertainty');
        }
      },
    });
    service.review({ id: drill.id, proposalDigest: drill.proposalDigest });
    const baselineIdentity = internals.sampleIdentity;
    const written = service.confirm(confirmation(drill));
    expect(written.status).toBe('written');
    expect(internals.sampleIdentity).not.toBe(baselineIdentity);
    expect(internals.writeTempIdentity).toBeNull();
    expect(fs.readFileSync(internals.samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_PROPOSAL);
  });

  it('reconciles rollback rename success followed by a thrown hook and returns recovered state', () => {
    let throwAfterRollbackCommit = true;
    const { service, drill, internals } = openDrill({
      renameHook({ source, destination }) {
        fs.renameSync(source, destination);
        if (source.endsWith('rollback.next') && throwAfterRollbackCommit) {
          throwAfterRollbackCommit = false;
          throw new Error('synthetic post-rollback-rename uncertainty');
        }
      },
    });
    service.review({ id: drill.id, proposalDigest: drill.proposalDigest });
    service.confirm(confirmation(drill));
    const proposalIdentity = internals.sampleIdentity;
    const rolledBack = service.rollback(confirmation(drill));
    expect(rolledBack.status).toBe('rolled_back');
    expect(internals.sampleIdentity).not.toBe(proposalIdentity);
    expect(internals.rollbackTempIdentity).toBeNull();
    expect(fs.readFileSync(internals.samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
  });

  it('rejects same-content target bytes when the replacement identity is not the registered stage object', () => {
    let copyProposalWithoutRename = true;
    let registeredStageIdentity;
    let registeredBackupIdentity;
    let internals;
    const opened = openDrill({
      renameHook({ source, destination }) {
        if (source.endsWith('proposal.next') && copyProposalWithoutRename) {
          copyProposalWithoutRename = false;
          registeredStageIdentity = internals.writeTempIdentity;
          registeredBackupIdentity = internals.backupIdentity;
          fs.unlinkSync(destination);
          fs.writeFileSync(destination, fs.readFileSync(source));
          throw new Error('synthetic foreign same-content target');
        }
        fs.renameSync(source, destination);
      },
    });
    const { service, drill } = opened;
    internals = opened.internals;
    service.review({ id: drill.id, proposalDigest: drill.proposalDigest });
    const originalIdentity = internals.sampleIdentity;
    const uncertain = service.confirm(confirmation(drill));
    expect(uncertain.status).not.toBe('written');
    expect(internals.sampleIdentity).toBe(originalIdentity);
    expect(internals.writeTempIdentity).toBe(registeredStageIdentity);
    expect(internals.backupIdentity).toBe(registeredBackupIdentity);
    const backupStat = fs.statSync(path.join(internals.sampleDir, 'backup.md'), { bigint: true });
    expect({ dev: String(backupStat.dev), ino: String(backupStat.ino), nlink: Number(backupStat.nlink) }).toEqual(registeredBackupIdentity);
    expect(fs.readFileSync(path.join(internals.sampleDir, 'backup.md'), 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
    const foreignStat = fs.statSync(internals.samplePath, { bigint: true });
    const foreignIdentity = { dev: String(foreignStat.dev), ino: String(foreignStat.ino), nlink: Number(foreignStat.nlink) };
    expect(foreignIdentity).not.toEqual(originalIdentity);
    expect(foreignIdentity).not.toEqual(registeredStageIdentity);
    expect(fs.readFileSync(internals.samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_PROPOSAL);
    expect(() => service.rollback(confirmation(drill))).toThrow('archive-drill-file-identity-conflict');
  });

  it('retains the backup after write readback failure and only rolls back the exact proposal bytes', () => {
    const { service, drill, internals } = openDrill({
      readbackHook({ text, purpose }) { return purpose === 'write' ? 'mismatched readback' : text; },
    });
    service.review({ id: drill.id, proposalDigest: drill.proposalDigest });
    const failed = service.confirm(confirmation(drill));
    expect(failed.status).toBe('write_readback_failed');
    expect(failed.writtenDigest).toBeNull();
    expect(failed.backupDigest).toBe(drill.baselineDigest);
    expect(fs.readFileSync(internals.samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_PROPOSAL);
    const rolledBack = service.rollback(confirmation(drill));
    expect(rolledBack.status).toBe('rolled_back');
    expect(fs.readFileSync(internals.samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
    fs.writeFileSync(internals.samplePath, '# 内容已被外部修改\n', 'utf8');
    expect(() => service.rollback(confirmation(drill))).toThrow('archive-drill-current-content-changed');
    expect(fs.readFileSync(path.join(internals.sampleDir, 'backup.md'), 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
  });

  it('invalidates the previous proposal when a new sample session is explicitly created', () => {
    const { service, drill, internals } = openDrill();
    const replacement = service.start();
    expect(replacement.id).not.toBe(drill.id);
    expect(fs.existsSync(internals.root)).toBe(false);
    expect(() => service.review({ id: drill.id, proposalDigest: drill.proposalDigest })).toThrow('archive-drill-session-expired');
    expect(fs.readFileSync(service.sessions.get(replacement.id).samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
  });

  it('keeps the write drill owner-only, rejects path/body DTOs, and does not mutate handoffs or queues', async () => {
    const stateDir = tempRoot();
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    const card = store.saveCard({ title: '合成业务卡', projectName: '合成项目' });
    const agent = await store.createAgent({ name: '合成 Agent', projectName: '合成项目' });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '既有合成任务', cardId: card.id, agentId: agent.id });
    const guest = ownerService(store, 'user');
    await expect(guest.startSyntheticArchiveDrill()).rejects.toThrow('owner-required');
    const owner = ownerService(store);
    const drill = await owner.startSyntheticArchiveDrill();
    expect((await owner.getWorkspace()).syntheticArchiveDrill).toEqual(drill);
    expect(() => syntheticArchiveDrillReviewInput().parse({ id: drill.id, proposalDigest: drill.proposalDigest, path: 'C:\\archive\\99.md' })).toThrow();
    expect(() => syntheticArchiveDrillConfirmationInput().parse({ ...confirmation(drill), text: '真实正文' })).toThrow();
    expect(() => store.reviewSyntheticArchiveDrill({ id: drill.id, proposalDigest: drill.proposalDigest, path: 'C:\\archive\\99.md' })).toThrow('invalid-archive-drill-input');
    const reviewed = await owner.reviewSyntheticArchiveDrill({ id: drill.id, proposalDigest: drill.proposalDigest });
    const written = await owner.confirmSyntheticArchiveDrill(confirmation(drill));
    expect(written.status).toBe('written');
    const rolledBack = await owner.rollbackSyntheticArchiveDrill(confirmation(drill));
    expect(rolledBack.status).toBe('rolled_back');
    expect(reviewed.review.status).toBe('synthetic_review_only');
    expect(store.listHandoffs()).toHaveLength(1);
    expect(store.getHandoff(handoff.id).execution.status).toBe('pending');
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_execution_queue').get().count).toBe(0);
    expect(store.listCards()).toHaveLength(1);
  });

  it('refreshes backup evidence on the same observer after a prepared writer exits', async () => {
    const root = tempRoot();
    const temp = path.join(root, 'temp'); const stateDir = path.join(root, 'state');
    fs.mkdirSync(temp); fs.mkdirSync(stateDir);
    const initializer = new WorkbenchStore(stateDir, { syntheticArchiveTempRoot: temp }); initializer.close();
    const script = [
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "import fs from 'node:fs';",
      "import { DatabaseSync } from 'node:sqlite';",
      "const { SyntheticArchiveDrillService } = await import(pathToFileURL(path.resolve('plugins/dsh-workbench/src/host/synthetic-archive-drill.mjs')).href);",
      "const [stateDir, temp] = process.argv.slice(-2);",
      "const db = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));",
      "const { prepareArchiveDrillJournal } = await import(pathToFileURL(path.resolve('plugins/dsh-workbench/src/host/synthetic-archive-drill-journal.mjs')).href);",
      "const journal = { prepare(record) { prepareArchiveDrillJournal(db, record); }, complete() {} };",
      "const service = new SyntheticArchiveDrillService({ tempRoot: temp, journal, renameHook({ source }) { if (source.endsWith('proposal.next')) { fs.writeSync(1, 'prepared\\n'); const byte = Buffer.alloc(1); fs.readSync(0, byte, 0, 1, null); process.exit(23); } } });",
      "const drill = service.start(); service.review({ id: drill.id, proposalDigest: drill.proposalDigest }); service.confirm({ id: drill.id, proposalDigest: drill.proposalDigest, confirmed: true });",
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, '--', stateDir, temp], {
      cwd: path.resolve('.'), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = ''; let errorOutput = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { errorOutput += chunk.toString(); });
    let timeout;
    try {
      await new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('writer child did not prepare journal')), 10_000);
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error('writer child exited before prepare (' + code + '): ' + errorOutput)));
        child.stdout.on('data', () => { if (output.includes('prepared\n')) resolve(); });
      });
      clearTimeout(timeout);
      const observer = new WorkbenchStore(stateDir, { syntheticArchiveTempRoot: temp }); stores.push(observer);
      const whileActive = observer.getSyntheticArchiveDrill();
      expect(whileActive.recoveryOutcome).toBe('writer-active');
      expect(whileActive.backupDigest).toBeNull();

      child.stdin.write('x');
      const [exitCode] = await once(child, 'exit');
      expect(exitCode).toBe(23);
      const refreshed = observer.getSyntheticArchiveDrill();
      expect(refreshed).toMatchObject({ status: 'recovery_read_only', recoveryOutcome: 'baseline-present', backupDigest: SYNTHETIC_ARCHIVE_BASELINE_SHA256 });
      const freshObserver = new WorkbenchStore(stateDir, { syntheticArchiveTempRoot: temp }); stores.push(freshObserver);
      const fresh = freshObserver.getSyntheticArchiveDrill();
      expect(refreshed).toMatchObject({ recoveryOutcome: fresh.recoveryOutcome, backupDigest: fresh.backupDigest });
      expect(refreshed.writeError).toContain('样例仍是原基线');
      expect(() => observer.rollbackSyntheticArchiveDrill(confirmation(refreshed))).toThrow('archive-drill-recovery-read-only');
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && !child.killed) child.kill();
    }
  });

  it('does not inspect a prepared target while its writer process is still active', () => {
    const root = tempRoot(); const temp = path.join(root, 'temp'); const stateDir = path.join(root, 'state'); fs.mkdirSync(temp); fs.mkdirSync(stateDir);
    let observed = null; let observer = null;
    const store = new WorkbenchStore(stateDir, { syntheticArchiveTempRoot: temp, syntheticArchiveRenameHook({ source, destination }) {
      observer = new WorkbenchStore(stateDir, { syntheticArchiveTempRoot: temp });
      observed = observer.getSyntheticArchiveDrill();
      fs.renameSync(source, destination);
    } }); stores.push(store);
    const drill = store.startSyntheticArchiveDrill(); store.reviewSyntheticArchiveDrill({ id: drill.id, proposalDigest: drill.proposalDigest });
    const written = store.confirmSyntheticArchiveDrill(confirmation(drill));
    expect(observed.status).toBe('recovery_read_only'); expect(observed.recoveryOutcome).toBe('writer-active');
    expect(observed.writeError).toContain('记录进程仍活动'); expect(written.status).toBe('written');
    observer.close();
  });
  it('reads prepared replacement outcomes after an unclean child-process exit without restoring write authority', () => {
    const runInterruptedWriter = (mode) => {
      const root = tempRoot();
      const stateDir = path.join(root, 'state'); fs.mkdirSync(stateDir);
      const initializer = new WorkbenchStore(stateDir, { syntheticArchiveTempRoot: root }); initializer.close();
      const script = [
        "import path from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        "import fs from 'node:fs';",
        "import { DatabaseSync } from 'node:sqlite';",
        "const { SyntheticArchiveDrillService } = await import(pathToFileURL(path.resolve('plugins/dsh-workbench/src/host/synthetic-archive-drill.mjs')).href);",
        "const [stateDir, root, mode] = process.argv.slice(-3);",
        "const db = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));",
        "const { prepareArchiveDrillJournal } = await import(pathToFileURL(path.resolve('plugins/dsh-workbench/src/host/synthetic-archive-drill-journal.mjs')).href);",
        "const journal = { prepare(record) { prepareArchiveDrillJournal(db, record); }, complete() {} };",
        "const service = new SyntheticArchiveDrillService({ tempRoot: root, journal, renameHook({ source, destination }) { const rollback = source.endsWith('rollback.next'); const interrupt = mode.startsWith('rollback-') ? rollback : !rollback; if (interrupt && mode.endsWith('-before')) process.exit(21); fs.renameSync(source, destination); if (interrupt) process.exit(22); } });",
        "const drill = service.start(); service.review({ id: drill.id, proposalDigest: drill.proposalDigest }); service.confirm({ id: drill.id, proposalDigest: drill.proposalDigest, confirmed: true }); if (mode.startsWith('rollback-')) service.rollback({ id: drill.id, proposalDigest: drill.proposalDigest, confirmed: true });",
      ].join('\n');
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, '--', stateDir, root, mode], { cwd: path.resolve('.'), windowsHide: true, shell: false, stdio: 'pipe', encoding: 'utf8', timeout: 15000 });
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr + child.stdout).toBe(mode.endsWith('-before') ? 21 : 22);
      return { root, stateDir };
    };

    const before = runInterruptedWriter('write-before');
    const beforeStore = new WorkbenchStore(before.stateDir, { syntheticArchiveTempRoot: before.root }); stores.push(beforeStore);
    const beforeDrill = beforeStore.getSyntheticArchiveDrill();
    expect(beforeDrill.status).toBe('recovery_read_only');
    expect(beforeDrill.recoveryOutcome).toBe('baseline-present');
    expect(beforeDrill.writeError).toContain('样例仍是原基线');
    expect(() => beforeStore.rollbackSyntheticArchiveDrill(confirmation(beforeDrill))).toThrow('archive-drill-recovery-read-only');

    const after = runInterruptedWriter('write-after');
    const record = new WorkbenchStore(after.stateDir, { syntheticArchiveTempRoot: after.root }); stores.push(record);
    const drill = record.getSyntheticArchiveDrill();
    expect(drill.status).toBe('recovery_read_only');
    expect(drill.recoveryOutcome).toBe('proposal-present');
    expect(drill.writeError).toContain('样例已是固定提案内容');
    expect(() => record.rollbackSyntheticArchiveDrill(confirmation(drill))).toThrow('archive-drill-recovery-read-only');
    const session = record.syntheticArchiveDrill.sessions.get(drill.id);
    const externalText = '# 外部替换\n'; fs.writeFileSync(session.samplePath, externalText, 'utf8');
    record.close();
    const conflictStore = new WorkbenchStore(after.stateDir, { syntheticArchiveTempRoot: after.root }); stores.push(conflictStore);
    const conflict = conflictStore.getSyntheticArchiveDrill();
    expect(conflict.status).toBe('recovery_read_only');
    expect(conflict.recoveryOutcome).toBe('target-conflict');
    expect(fs.readFileSync(session.samplePath, 'utf8')).toBe(externalText);
    expect(conflict.backupDigest).toBeNull();
    expect(fs.readFileSync(path.join(session.sampleDir, 'backup.md'), 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);

    const rollbackBefore = runInterruptedWriter('rollback-before');
    const rollbackBeforeStore = new WorkbenchStore(rollbackBefore.stateDir, { syntheticArchiveTempRoot: rollbackBefore.root }); stores.push(rollbackBeforeStore);
    const rollbackBeforeDrill = rollbackBeforeStore.getSyntheticArchiveDrill();
    expect(rollbackBeforeDrill.status).toBe('recovery_read_only');
    expect(rollbackBeforeDrill.recoveryOutcome).toBe('rollback-not-applied');
    expect(rollbackBeforeDrill.backupDigest).toBe(SYNTHETIC_ARCHIVE_BASELINE_SHA256);
    expect(rollbackBeforeDrill.writeError).toContain('回滚替换未发生');

    const rollbackAfter = runInterruptedWriter('rollback-after');
    const rollbackAfterStore = new WorkbenchStore(rollbackAfter.stateDir, { syntheticArchiveTempRoot: rollbackAfter.root }); stores.push(rollbackAfterStore);
    const rollbackAfterDrill = rollbackAfterStore.getSyntheticArchiveDrill();
    expect(rollbackAfterDrill.status).toBe('recovery_read_only');
    expect(rollbackAfterDrill.recoveryOutcome).toBe('rollback-present');
    expect(rollbackAfterDrill.backupDigest).toBe(SYNTHETIC_ARCHIVE_BASELINE_SHA256);
    expect(rollbackAfterDrill.writeError).toContain('回滚替换结果与记录匹配');

    const raced = runInterruptedWriter('write-before');
    const drillRootName = fs.readdirSync(raced.root).find((name) => name.startsWith('dsh-workbench-archive-drill-'));
    const sampleDir = path.join(raced.root, drillRootName, 'sample');
    const samplePath = path.join(sampleDir, 'sample.md');
    const stagePath = path.join(sampleDir, 'proposal.next');
    fs.writeFileSync(samplePath, SYNTHETIC_ARCHIVE_PROPOSAL, 'utf8');
    fs.writeFileSync(stagePath, SYNTHETIC_ARCHIVE_BASELINE, 'utf8');
    const displacedPath = path.join(sampleDir, 'race-displaced.md');
    const legacyReadText = fs.readFileSync(samplePath, 'utf8');
    const stageIdentityBefore = fs.lstatSync(stagePath);
    const originalLstatSync = fs.lstatSync;
    let sampleLstatCount = 0;
    let raceStore;
    try {
      fs.lstatSync = function (filePath, ...args) {
        if (filePath === samplePath && ++sampleLstatCount === 2) {
          fs.renameSync(samplePath, displacedPath);
          fs.renameSync(stagePath, samplePath);
        }
        return originalLstatSync.call(this, filePath, ...args);
      };
      raceStore = new WorkbenchStore(raced.stateDir, { syntheticArchiveTempRoot: raced.root }); stores.push(raceStore);
    } finally {
      fs.lstatSync = originalLstatSync;
    }
    const raceResult = raceStore.getSyntheticArchiveDrill();
    expect(sampleLstatCount).toBeGreaterThanOrEqual(2);
    const legacyClassifiedStat = fs.lstatSync(samplePath);
    expect(legacyReadText).toBe(SYNTHETIC_ARCHIVE_PROPOSAL);
    expect(legacyClassifiedStat.dev).toBe(stageIdentityBefore.dev);
    expect(legacyClassifiedStat.ino).toBe(stageIdentityBefore.ino);
    expect(raceResult.status).toBe('recovery_read_only');
    expect(raceResult.recoveryOutcome).toBe('target-conflict');
    expect(fs.readFileSync(samplePath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_BASELINE);
    expect(fs.readFileSync(displacedPath, 'utf8')).toBe(SYNTHETIC_ARCHIVE_PROPOSAL);
  });

  it('renders only synthetic steps, exact diff, simulated review, and explicit confirmation controls', () => {
    const proposed = {
      id: 'drill-1', sampleFile: 'sample.md', status: 'proposed', baselineText: SYNTHETIC_ARCHIVE_BASELINE,
      proposalText: SYNTHETIC_ARCHIVE_PROPOSAL, diff: syntheticArchiveDiff(), baselineDigest: SYNTHETIC_ARCHIVE_BASELINE_SHA256,
      proposalDigest: SYNTHETIC_ARCHIVE_PROPOSAL_SHA256, review: null,
    };
    const html = renderToStaticMarkup(React.createElement(SyntheticArchiveDrillPanel, { drill: proposed, busy: false }));
    expect(html).toContain('精确提案差异');
    expect(html).toContain('运行合成规则审查');
    expect(html).not.toContain('textarea');
    expect(html).not.toContain('真实档案路径');
    const reviewed = renderToStaticMarkup(React.createElement(SyntheticArchiveDrillPanel, {
      drill: { ...proposed, status: 'reviewed', review: { status: 'synthetic_review_only', label: '合成规则核查完成', note: '不是独立真人复核或正式批准。', proposalDigest: proposed.proposalDigest } }, busy: false,
    }));
    expect(reviewed).toContain('确认写入这个合成样例');
    expect(reviewed).toContain('不是正式档案确认或授权');
    expect(reviewed).not.toContain('真实文件路径');

    const recovered = renderToStaticMarkup(React.createElement(SyntheticArchiveDrillPanel, {
      drill: { ...proposed, status: 'recovery_read_only', recoveryOutcome: 'proposal-present', writeError: '恢复核对（proposal-present）：样例已是固定提案内容。' },
      busy: false, onStart: () => {}, onReview: () => {}, onConfirm: () => {}, onRollback: () => {},
    }));
    expect(recovered).toContain('中断记录 · 只读核对');
    expect(recovered).toContain('开始新合成演练（旧样例与备份保留）');
    expect(recovered).not.toContain('运行合成规则审查');
    expect(recovered).not.toContain('确认写入这个合成样例');
    expect(recovered).not.toContain('冲突检查并回滚');
  });
});
