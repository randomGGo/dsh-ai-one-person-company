import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import {
  SYNTHETIC_ARCHIVE_BASELINE,
  SYNTHETIC_ARCHIVE_BASELINE_SHA256,
  SYNTHETIC_ARCHIVE_FILE,
  SYNTHETIC_ARCHIVE_PROPOSAL,
  SYNTHETIC_ARCHIVE_PROPOSAL_SHA256,
  syntheticArchiveDiff,
} from '../shared/synthetic-archive-drill.mjs';

const ACTIVE_WRITE_STATUSES = new Set(['write_failed', 'written', 'write_readback_failed', 'rollback_readback_failed']);

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function samePath(left, right) {
  const a = path.resolve(left).replace(/^\\\\\?\\/, '');
  const b = path.resolve(right).replace(/^\\\\\?\\/, '');
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function filesystemIdentity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function fileIdentity(stat) {
  return { ...filesystemIdentity(stat), nlink: Number(stat.nlink) };
}

function lstatOrNull(filePath) {
  try { return fs.lstatSync(filePath); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

function sameFilesystemIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

function sameIdentity(left, right) {
  return Boolean(sameFilesystemIdentity(left, right) && left.nlink === 1 && right.nlink === 1);
}

export class SyntheticArchiveDrillService {
  constructor({ tempRoot = os.tmpdir(), readbackHook = null, renameHook = null, journal = null } = {}) {
    this.tempRootInput = tempRoot;
    this.tempRoot = null;
    this.readbackHook = readbackHook;
    this.renameHook = renameHook;
    this.journal = journal;
    this.sessions = new Map();
    this.currentId = null;
    this.closed = false;
    this.#loadPreparedJournal();
  }

  start() {
    this.#assertOpen();
    const previous = this.currentId && this.sessions.get(this.currentId);
    if (previous && ACTIVE_WRITE_STATUSES.has(previous.status)) throw new Error('archive-drill-must-rollback-before-restart');
    if (previous) {
      if (!previous.recovered) this.#removeSessionFiles(previous);
      this.sessions.delete(previous.id);
      this.currentId = null;
    }

    try {
      const tempStat = fs.statSync(this.tempRootInput);
      if (!tempStat.isDirectory()) throw new Error('archive-drill-temp-root-unavailable');
      this.tempRoot = fs.realpathSync(this.tempRootInput);
    } catch { throw new Error('archive-drill-temp-root-unavailable'); }
    const root = fs.mkdtempSync(path.join(this.tempRoot, 'dsh-workbench-archive-drill-'));
    const sampleDir = path.join(root, 'sample');
    fs.mkdirSync(sampleDir, { mode: 0o700 });
    const samplePath = path.join(sampleDir, SYNTHETIC_ARCHIVE_FILE);
    const sampleIdentity = this.#createFile(samplePath, SYNTHETIC_ARCHIVE_BASELINE);
    const rootRealPath = fs.realpathSync(root);
    const sampleDirRealPath = fs.realpathSync(sampleDir);
    const rootIdentity = filesystemIdentity(fs.lstatSync(root, { bigint: true }));
    const sampleDirIdentity = filesystemIdentity(fs.lstatSync(sampleDir, { bigint: true }));
    const id = randomUUID();
    const session = {
      id,
      root: rootRealPath,
      sampleDir: sampleDirRealPath,
      rootIdentity,
      sampleDirIdentity,
      samplePath: path.join(sampleDirRealPath, SYNTHETIC_ARCHIVE_FILE),
      sampleIdentity,
      backupIdentity: null,
      writeTempIdentity: null,
      rollbackTempIdentity: null,
      status: 'proposed',
      baselineDigest: SYNTHETIC_ARCHIVE_BASELINE_SHA256,
      proposalDigest: SYNTHETIC_ARCHIVE_PROPOSAL_SHA256,
      review: null,
      backupDigest: null,
      writtenDigest: null,
      rollbackDigest: null,
      writeError: null,
      rollbackError: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (!samePath(rootRealPath, root) || !samePath(sampleDirRealPath, sampleDir)) throw new Error('archive-drill-sample-creation-failed');
    this.#verifyBaseline(session);
    this.sessions.set(id, session);
    this.currentId = id;
    return this.#public(session);
  }

  getCurrent() {
    this.#assertOpen();
    const session = this.currentId ? this.sessions.get(this.currentId) : null;
    if (session?.recovered && !this.#refreshRecovery(session)) return null;
    return session ? this.#public(session) : null;
  }

  get(id) {
    this.#assertOpen();
    const session = this.#session(id);
    if (session.recovered && !this.#refreshRecovery(session)) throw new Error('archive-drill-session-expired');
    return this.#public(session);
  }

  review(input) {
    this.#assertInput(input, ['id', 'proposalDigest']);
    const { id, proposalDigest } = input;
    const session = this.#session(id);
    if (session.recovered) throw new Error('archive-drill-recovery-read-only');
    this.#assertDigest(session, proposalDigest);
    if (session.status === 'reviewed') {
      this.#verifyBaseline(session);
      return this.#public(session);
    }
    if (session.status !== 'proposed') throw new Error('archive-drill-review-stage-conflict');
    this.#verifyBaseline(session);
    session.review = {
      status: 'synthetic_review_only',
      label: '合成规则核查完成',
      outcome: 'pass',
      proposalDigest: session.proposalDigest,
      checkedAt: new Date().toISOString(),
      note: '程序检查固定合成变更与基线；不是独立真人复核或正式批准。',
    };
    session.status = 'reviewed';
    session.updatedAt = session.review.checkedAt;
    return this.#public(session);
  }

  confirm(input) {
    this.#assertInput(input, ['id', 'proposalDigest', 'confirmed']);
    const { id, proposalDigest, confirmed } = input;
    const session = this.#session(id);
    if (session.recovered) throw new Error('archive-drill-recovery-read-only');
    this.#assertDigest(session, proposalDigest);
    if (confirmed !== true) throw new Error('archive-drill-user-confirmation-required');
    if (session.status === 'written') {
      const current = this.#readSample(session, session.sampleIdentity, 'confirm-repeat');
      if (sha256(current) !== session.writtenDigest) throw new Error('archive-drill-current-content-changed');
      return this.#public(session);
    }
    if (session.status === 'rolled_back') throw new Error('archive-drill-already-rolled-back');
    if (session.status === 'write_readback_failed') {
      const current = this.#readSample(session, session.sampleIdentity, 'confirm-retry');
      if (sha256(current) !== session.proposalDigest) throw new Error('archive-drill-current-content-changed');
      session.status = 'written';
      session.writtenDigest = session.proposalDigest;
      session.writeError = null;
      session.updatedAt = new Date().toISOString();
      return this.#public(session);
    }
    if (!['reviewed', 'write_failed'].includes(session.status) || session.review?.status !== 'synthetic_review_only'
      || session.review.proposalDigest !== session.proposalDigest) throw new Error('archive-drill-review-required');
    this.#verifyBaseline(session);
    this.#ensureBackup(session);
    session.status = 'write_failed';
    session.writeError = null;
    try {
      this.#writeProposalAtomically(session);
      const readback = this.#readSample(session, session.sampleIdentity, 'write');
      if (sha256(readback) !== session.proposalDigest || readback !== SYNTHETIC_ARCHIVE_PROPOSAL) {
        session.status = 'write_readback_failed';
        session.writeError = '写入后读回版本与提案不一致；备份保留，尚未确认写入成功。';
      } else {
        session.status = 'written';
        session.writtenDigest = session.proposalDigest;
      }
    } catch (error) {
      let content = null;
      try {
        content = this.#readSample(session, session.sampleIdentity, 'write-failure-check');
      } catch { /* Preserve registered identities when the destination cannot be proven. */ }
      if (content === SYNTHETIC_ARCHIVE_BASELINE) {
        session.status = 'write_failed';
        session.writeError = `样例仍是原基线；写入未完成，备份保留，可在基线复核后重试：${shortReason(error)}`;
      } else {
        session.status = 'write_readback_failed';
        session.writeError = `写入后读回失败或路径冲突；备份保留，尚未确认写入成功：${shortReason(error)}`;
      }
    }
    session.updatedAt = new Date().toISOString();
    return this.#public(session);
  }

  rollback(input) {
    this.#assertInput(input, ['id', 'proposalDigest', 'confirmed']);
    const { id, proposalDigest, confirmed } = input;
    const session = this.#session(id);
    if (session.recovered) throw new Error('archive-drill-recovery-read-only');
    this.#assertDigest(session, proposalDigest);
    if (confirmed !== true) throw new Error('archive-drill-rollback-confirmation-required');
    if (session.status === 'rolled_back') {
      const restored = this.#readSample(session, session.sampleIdentity, 'rollback-repeat');
      if (sha256(restored) !== session.baselineDigest) throw new Error('archive-drill-current-content-changed');
      return this.#public(session);
    }
    if (session.status === 'rollback_readback_failed') {
      const restored = this.#readSample(session, session.sampleIdentity, 'rollback-retry');
      if (sha256(restored) !== session.baselineDigest || restored !== SYNTHETIC_ARCHIVE_BASELINE) throw new Error('archive-drill-current-content-changed');
      session.status = 'rolled_back';
      session.rollbackDigest = session.baselineDigest;
      session.rollbackError = null;
      session.updatedAt = new Date().toISOString();
      return this.#public(session);
    }
    if (!['written', 'write_readback_failed', 'rollback_readback_failed'].includes(session.status)) throw new Error('archive-drill-rollback-stage-conflict');
    const current = this.#readSample(session, session.sampleIdentity, 'rollback-current');
    if (sha256(current) !== session.proposalDigest) throw new Error('archive-drill-current-content-changed');
    const backup = this.#readBackup(session);
    if (sha256(backup) !== session.baselineDigest || backup !== SYNTHETIC_ARCHIVE_BASELINE) throw new Error('archive-drill-backup-conflict');
    const identityBeforeRollback = session.sampleIdentity;
    try {
      this.#writeRollbackAtomically(session, backup);
      const restored = this.#readSample(session, session.sampleIdentity, 'rollback');
      if (sha256(restored) !== session.baselineDigest || restored !== SYNTHETIC_ARCHIVE_BASELINE) {
        session.status = 'rollback_readback_failed';
        session.rollbackError = '回滚后读回版本不匹配；备份保留，尚未确认恢复完成。';
      } else {
        session.status = 'rolled_back';
        session.rollbackDigest = session.baselineDigest;
        session.rollbackError = null;
      }
    } catch (error) {
      if (session.sampleIdentity === identityBeforeRollback) throw error;
      session.status = 'rollback_readback_failed';
      session.rollbackError = `回滚后读回失败；备份保留，尚未确认恢复完成：${shortReason(error)}`;
    }
    session.updatedAt = new Date().toISOString();
    return this.#public(session);
  }

  close() {
    if (this.closed) return;
    let preparedIds = new Set(); let journalAvailable = true;
    try { if (this.journal?.listPrepared) preparedIds = new Set(this.journal.listPrepared().map((row) => row.session_id)); } catch { if (this.journal) journalAvailable = false; }
    for (const session of this.sessions.values()) {
      if (!journalAvailable || session.recovered || preparedIds.has(session.id) || ['write_readback_failed', 'rollback_readback_failed'].includes(session.status)) continue;
      try { this.#removeSessionFiles(session); } catch { /* Never follow or remove a replaced external target. */ }
    }
    this.sessions.clear();
    this.currentId = null;
    this.closed = true;
  }

  #assertOpen() {
    if (this.closed) throw new Error('archive-drill-session-expired');
  }

  #assertInput(input, fields) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !fields.includes(key))) {
      throw new Error('invalid-archive-drill-input');
    }
  }

  #session(id) {
    this.#assertOpen();
    if (typeof id !== 'string' || !id) throw new Error('archive-drill-session-not-found');
    const session = this.sessions.get(id);
    if (!session) throw new Error('archive-drill-session-expired');
    return session;
  }

  #assertDigest(session, digest) {
    if (digest !== session.proposalDigest || digest !== SYNTHETIC_ARCHIVE_PROPOSAL_SHA256) throw new Error('archive-drill-proposal-stale');
  }

  #checkDirectories(session) {
    try {
      const root = fs.lstatSync(session.root, { bigint: true });
      const sampleDir = fs.lstatSync(session.sampleDir, { bigint: true });
      if (!root.isDirectory() || root.isSymbolicLink() || !sampleDir.isDirectory() || sampleDir.isSymbolicLink()
        || !sameFilesystemIdentity(session.rootIdentity, filesystemIdentity(root))
        || !sameFilesystemIdentity(session.sampleDirIdentity, filesystemIdentity(sampleDir))) throw new Error('archive-drill-path-conflict');
      if (!samePath(fs.realpathSync(session.root), session.root) || !samePath(fs.realpathSync(session.sampleDir), session.sampleDir)
        || !samePath(path.dirname(session.sampleDir), session.root)) throw new Error('archive-drill-path-conflict');
    } catch (error) {
      if (error?.code === 'ENOENT') throw new Error('archive-drill-sample-missing');
      throw error;
    }
  }

  #readFixedFile(session, filePath, expectedIdentity, purpose) {
    this.#checkDirectories(session);
    const stat = fs.lstatSync(filePath, { bigint: true });
    if (stat.size > BigInt(Math.max(Buffer.byteLength(SYNTHETIC_ARCHIVE_BASELINE), Buffer.byteLength(SYNTHETIC_ARCHIVE_PROPOSAL)))) return null;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || !samePath(fs.realpathSync(filePath), filePath)) throw new Error('archive-drill-file-identity-conflict');
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(filePath, flags);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      const identity = fileIdentity(opened);
      if (!opened.isFile() || opened.nlink !== 1n || !sameFilesystemIdentity(fileIdentity(stat), identity)
        || (expectedIdentity && !sameIdentity(expectedIdentity, identity))) throw new Error('archive-drill-file-identity-conflict');
      const text = fs.readFileSync(fd, 'utf8');
      const after = fs.fstatSync(fd, { bigint: true });
      if (!sameIdentity(identity, fileIdentity(after))) throw new Error('archive-drill-file-identity-conflict');
      if (purpose === 'sample' && this.readbackHook) return this.readbackHook({ id: session.id, text, purpose: session.readbackPurpose });
      return text;
    } finally {
      fs.closeSync(fd);
    }
  }

  #readSample(session, expectedIdentity, purpose) {
    session.readbackPurpose = purpose;
    const text = this.#readFixedFile(session, session.samplePath, expectedIdentity, 'sample');
    if (typeof text !== 'string') throw new Error('archive-drill-readback-invalid');
    return text;
  }

  #verifyBaseline(session) {
    const text = this.#readSample(session, session.sampleIdentity, 'baseline');
    if (text !== SYNTHETIC_ARCHIVE_BASELINE || sha256(text) !== session.baselineDigest) throw new Error('archive-drill-baseline-conflict');
  }

  #createFile(filePath, text) {
    const fd = fs.openSync(filePath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) throw new Error('archive-drill-file-identity-conflict');
      return fileIdentity(stat);
    }
    finally { fs.closeSync(fd); }
  }

  #ensureBackup(session) {
    const backupPath = path.join(session.sampleDir, 'backup.md');
    if (session.backupIdentity) {
      const text = this.#readFixedFile(session, backupPath, session.backupIdentity, 'backup');
      if (sha256(text) !== session.baselineDigest || text !== SYNTHETIC_ARCHIVE_BASELINE) throw new Error('archive-drill-backup-conflict');
      return;
    }
    if (lstatOrNull(backupPath)) throw new Error('archive-drill-backup-conflict');
    session.backupIdentity = this.#createFile(backupPath, SYNTHETIC_ARCHIVE_BASELINE);
    session.backupDigest = sha256(this.#readFixedFile(session, backupPath, session.backupIdentity, 'backup'));
    if (session.backupDigest !== session.baselineDigest) throw new Error('archive-drill-backup-conflict');
  }

  #readBackup(session) {
    if (!session.backupIdentity || session.backupDigest !== session.baselineDigest) throw new Error('archive-drill-backup-missing');
    return this.#readFixedFile(session, path.join(session.sampleDir, 'backup.md'), session.backupIdentity, 'backup');
  }

  #writeProposalAtomically(session) {
    this.#verifyBaseline(session);
    const tempPath = path.join(session.sampleDir, 'proposal.next');
    if (lstatOrNull(tempPath)) {
      if (!session.writeTempIdentity) throw new Error('archive-drill-write-temp-conflict');
      const text = this.#readFixedFile(session, tempPath, session.writeTempIdentity, 'write-temp');
      if (text !== SYNTHETIC_ARCHIVE_PROPOSAL) throw new Error('archive-drill-write-temp-conflict');
    } else {
      session.writeTempIdentity = this.#createFile(tempPath, SYNTHETIC_ARCHIVE_PROPOSAL);
    }
    this.#verifyBaseline(session);
    this.#replaceSample(session, tempPath, session.writeTempIdentity, SYNTHETIC_ARCHIVE_PROPOSAL, 'writeTempIdentity');
  }

  #writeRollbackAtomically(session, baseline) {
    const tempPath = path.join(session.sampleDir, 'rollback.next');
    if (lstatOrNull(tempPath)) {
      if (!session.rollbackTempIdentity) throw new Error('archive-drill-rollback-temp-conflict');
      const pending = this.#readFixedFile(session, tempPath, session.rollbackTempIdentity, 'rollback-temp');
      if (pending !== baseline) throw new Error('archive-drill-rollback-temp-conflict');
    } else {
      session.rollbackTempIdentity = this.#createFile(tempPath, baseline);
    }
    const current = this.#readSample(session, session.sampleIdentity, 'rollback-before-rename');
    if (sha256(current) !== session.proposalDigest) throw new Error('archive-drill-current-content-changed');
    this.#replaceSample(session, tempPath, session.rollbackTempIdentity, baseline, 'rollbackTempIdentity');
  }

  #replaceSample(session, tempPath, replacementIdentity, replacementContent, tempIdentityKey) {
    const operation = replacementContent === SYNTHETIC_ARCHIVE_PROPOSAL ? 'write' : 'rollback';
    if (this.journal) this.journal.prepare({ sessionId: session.id, operation, rootName: path.basename(session.root), rootIdentity: session.rootIdentity, sampleDirIdentity: session.sampleDirIdentity, originalIdentity: session.sampleIdentity, backupIdentity: session.backupIdentity, stageIdentity: replacementIdentity, baselineDigest: session.baselineDigest, proposalDigest: session.proposalDigest });
    try { this.#rename(tempPath, session.samplePath); }
    catch (error) {
      try { const committed = this.#readFixedFile(session, session.samplePath, replacementIdentity, 'replace-outcome'); if (committed !== replacementContent) throw new Error('archive-drill-replacement-outcome-conflict'); }
      catch { throw error; }
    }
    const committed = this.#readFixedFile(session, session.samplePath, replacementIdentity, 'replace-confirm');
    if (committed !== replacementContent || sha256(committed) !== (operation === 'write' ? session.proposalDigest : session.baselineDigest)) throw new Error('archive-drill-replacement-outcome-conflict');
    session.sampleIdentity = replacementIdentity; session[tempIdentityKey] = null;
    if (this.journal) this.journal.complete(session.id, operation);
  }

  #loadPreparedJournal() {
    if (!this.journal?.listPrepared) return;
    let rows; try { rows = this.journal.listPrepared(); } catch { return; }
    const seen = new Set();
    for (const row of rows) {
      if (seen.has(row.session_id)) continue;
      seen.add(row.session_id);
      const active = writerState(Number(row.writer_pid));
      const record = this.#readPreparedRecord(row, active);
      this.sessions.set(record.id, record);
      if (!this.currentId || record.createdAt > this.sessions.get(this.currentId).createdAt) this.currentId = record.id;
    }
  }

  #refreshRecovery(session) {
    if (!['writer-active', 'writer-state-unknown'].includes(session.recoveryOutcome)) return true;
    let row;
    try { row = this.journal?.listPrepared?.().find((item) => item.session_id === session.id); } catch { return true; }
    if (!row || row.state !== 'prepared') {
      this.sessions.delete(session.id);
      if (this.currentId === session.id) this.currentId = null;
      return false;
    }
    const state = writerState(Number(row.writer_pid));
    Object.assign(session, this.#readPreparedRecord(row, state));
    return true;
  }
  #readPreparedRecord(row, writerActive) {
    const status = writerActive === 'active' ? 'writer-active' : writerActive === 'unknown' ? 'writer-state-unknown' : recoverOutcome(this.tempRootInput, row);
    const safeName = typeof row.root_name === 'string' && /^dsh-workbench-archive-drill-[A-Za-z0-9_-]+$/.test(row.root_name);
    const id = typeof row.session_id === 'string' ? row.session_id : 'invalid';
    let root = null; let sampleDir = null; let rootIdentity = null; let sampleDirIdentity = null;
    if (safeName) { root = path.join(this.tempRootInput, row.root_name); sampleDir = path.join(root, 'sample'); try { rootIdentity = JSON.parse(row.root_identity); sampleDirIdentity = JSON.parse(row.sample_dir_identity); } catch {} }
    const note = recoveryNote(status);
    return { id, root, sampleDir, rootIdentity, sampleDirIdentity, samplePath: sampleDir ? path.join(sampleDir, SYNTHETIC_ARCHIVE_FILE) : '', sampleIdentity: safeIdentity(row.original_identity), backupIdentity: safeIdentity(row.backup_identity), writeTempIdentity: safeIdentity(row.stage_identity), rollbackTempIdentity: null, status: 'recovery_read_only', recovered: true, recoveryOutcome: status, baselineDigest: row.baseline_digest, proposalDigest: row.proposal_digest, review: null, backupDigest: ['proposal-present', 'baseline-present', 'rollback-present', 'rollback-not-applied'].includes(status) ? row.baseline_digest : null, writtenDigest: null, rollbackDigest: null, writeError: note, rollbackError: null, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  #removeSessionFiles(session) {
    this.#checkDirectories(session);
    const files = [
      ['sample.md', session.sampleIdentity, [SYNTHETIC_ARCHIVE_BASELINE, SYNTHETIC_ARCHIVE_PROPOSAL]],
      ['backup.md', session.backupIdentity, [SYNTHETIC_ARCHIVE_BASELINE]],
      ['proposal.next', session.writeTempIdentity, [SYNTHETIC_ARCHIVE_PROPOSAL]],
      ['rollback.next', session.rollbackTempIdentity, [SYNTHETIC_ARCHIVE_BASELINE]],
    ];
    const removals = [];
    for (const [name, expected, allowedContents] of files) {
      const filePath = path.join(session.sampleDir, name);
      if (!lstatOrNull(filePath)) continue;
      if (!expected) throw new Error('archive-drill-file-identity-conflict');
      const content = this.#readFixedFile(session, filePath, expected, 'cleanup');
      if (!allowedContents.includes(content)) throw new Error('archive-drill-file-content-conflict');
      removals.push(filePath);
    }
    for (const filePath of removals) fs.unlinkSync(filePath);
    fs.rmdirSync(session.sampleDir);
    fs.rmdirSync(session.root);
  }

  #rename(source, destination) {
    if (this.renameHook) return this.renameHook({ source, destination });
    return fs.renameSync(source, destination);
  }

  #public(session) {
    return {
      id: session.id,
      sampleFile: SYNTHETIC_ARCHIVE_FILE,
      status: session.status,
      ...(session.recovered ? { recoveryOutcome: session.recoveryOutcome } : {}),
      baselineText: SYNTHETIC_ARCHIVE_BASELINE,
      proposalText: SYNTHETIC_ARCHIVE_PROPOSAL,
      diff: syntheticArchiveDiff(),
      baselineDigest: session.baselineDigest,
      proposalDigest: session.proposalDigest,
      review: session.review ? { ...session.review } : null,
      backupDigest: session.backupDigest,
      writtenDigest: session.writtenDigest,
      rollbackDigest: session.rollbackDigest,
      writeError: session.writeError,
      rollbackError: session.rollbackError,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }
}

function recoveryNote(outcome) {
  const labels = {
    'writer-active': '记录进程仍活动，尚未读取样例。',
    'writer-state-unknown': '无法确认记录进程已退出。',
    'proposal-present': '样例已是固定提案内容，备份身份与基线内容匹配。',
    'baseline-present': '样例仍是原基线，替换未发生，暂存提案身份与内容匹配。',
    'rollback-present': '样例已是原基线，回滚替换结果与记录匹配。',
    'rollback-not-applied': '样例仍是提案，回滚替换未发生，基线暂存身份与内容匹配。',
    'target-conflict': '样例对象或内容与记录不符，拒绝处理并保留备份。',
    'backup-conflict': '备份身份或内容不符，拒绝处理并保留现有文件。',
    'directory-conflict': '临时目录身份不符，拒绝处理并保留现有文件。',
    'journal-path-invalid': '临时目录记录不符合固定路径规则。',
    'journal-record-invalid': '记录摘要或操作不符合固定演练内容。',
    'target-missing': '演练样例或目录缺失，未做清理。',
    'target-unverifiable': '无法安全核对演练文件。',
    'sample-conflict': '样例文件身份冲突。',
    'stage-conflict': '暂存文件身份或内容冲突。',
  };
  return '恢复核对（' + outcome + '）：' + (labels[outcome] ?? '结果无法确认，拒绝处理并保留现有文件。') + ' 只读核对，不会续写或重新授权回滚。';
}

function safeIdentity(value) {
  try { const parsed = JSON.parse(value); if (typeof parsed.dev === 'string' && typeof parsed.ino === 'string' && parsed.nlink === 1) return parsed; } catch {}
  return null;
}

function writerState(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown';
  try { process.kill(pid, 0); return 'active'; } catch (error) { return error?.code === 'ESRCH' ? 'dead' : 'unknown'; }
}

function sameRecoverySnapshot(left, right) {
  return sameIdentity(fileIdentity(left), fileIdentity(right))
    && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function readVerifiedRecoveryFile(filePath, expectedInput) {
  const expected = Array.isArray(expectedInput) ? expectedInput.filter(Boolean) : [expectedInput].filter(Boolean);
  if (!expected.length) return null;
  let fd;
  try {
    const stat = fs.lstatSync(filePath, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || !expected.some((item) => sameIdentity(fileIdentity(stat), item))) return null;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd, { bigint: true });
    const identity = fileIdentity(opened);
    if (!opened.isFile() || opened.nlink !== 1n || !expected.some((item) => sameIdentity(identity, item)) || !sameRecoverySnapshot(stat, opened)) return null;
    const text = fs.readFileSync(fd, 'utf8');
    const afterRead = fs.fstatSync(fd, { bigint: true });
    if (!afterRead.isFile() || afterRead.nlink !== 1n || !sameRecoverySnapshot(opened, afterRead)) return null;
    const named = fs.lstatSync(filePath, { bigint: true });
    if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n || !sameRecoverySnapshot(afterRead, named)) return null;
    return { identity, content: text };
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function recoverOutcome(tempRootInput, row) {
  if (!['write', 'rollback'].includes(row.operation) || row.baseline_digest !== SYNTHETIC_ARCHIVE_BASELINE_SHA256 || row.proposal_digest !== SYNTHETIC_ARCHIVE_PROPOSAL_SHA256) return 'journal-record-invalid';
  if (typeof row.root_name !== 'string' || !/^dsh-workbench-archive-drill-[A-Za-z0-9_-]+$/.test(row.root_name)) return 'journal-path-invalid';
  try {
    const tempRoot = fs.realpathSync(tempRootInput); const root = path.join(tempRoot, row.root_name);
    if (path.dirname(root) !== tempRoot) return 'journal-path-invalid';
    const rootStat = fs.lstatSync(root, { bigint: true }); const sampleDir = path.join(root, 'sample'); const dirStat = fs.lstatSync(sampleDir, { bigint: true });
    const rootIdentity = JSON.parse(row.root_identity); const sampleDirIdentity = JSON.parse(row.sample_dir_identity);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !sameFilesystemIdentity(rootIdentity, filesystemIdentity(rootStat)) || !dirStat.isDirectory() || dirStat.isSymbolicLink() || !sameFilesystemIdentity(sampleDirIdentity, filesystemIdentity(dirStat)) || !samePath(fs.realpathSync(root), root) || !samePath(fs.realpathSync(sampleDir), sampleDir)) return 'directory-conflict';
    const samplePath = path.join(sampleDir, SYNTHETIC_ARCHIVE_FILE);
    const originalIdentity = safeIdentity(row.original_identity); const stageIdentity = safeIdentity(row.stage_identity);
    const sample = readVerifiedRecoveryFile(samplePath, [originalIdentity, stageIdentity]);
    if (!sample) {
      try { fs.lstatSync(samplePath, { bigint: true }); return 'target-conflict'; }
      catch (error) { if (error?.code === 'ENOENT') return 'target-missing'; throw error; }
    }
    const backup = readVerifiedRecoveryFile(path.join(sampleDir, 'backup.md'), safeIdentity(row.backup_identity));
    if (backup?.content !== SYNTHETIC_ARCHIVE_BASELINE || sha256(backup.content) !== row.baseline_digest) return 'backup-conflict';
    const sampleIdentity = sample.identity; const sampleText = sample.content;
    if (row.operation === 'write' && sameIdentity(sampleIdentity, stageIdentity) && sampleText === SYNTHETIC_ARCHIVE_PROPOSAL && sha256(sampleText) === row.proposal_digest) return 'proposal-present';
    if (row.operation === 'write' && sameIdentity(sampleIdentity, originalIdentity) && sampleText === SYNTHETIC_ARCHIVE_BASELINE && sha256(sampleText) === row.baseline_digest) {
      const stage = readVerifiedRecoveryFile(path.join(sampleDir, 'proposal.next'), stageIdentity);
      return stage?.content === SYNTHETIC_ARCHIVE_PROPOSAL ? 'baseline-present' : 'stage-conflict';
    }
    if (row.operation === 'rollback' && sameIdentity(sampleIdentity, stageIdentity) && sampleText === SYNTHETIC_ARCHIVE_BASELINE && sha256(sampleText) === row.baseline_digest) return 'rollback-present';
    if (row.operation === 'rollback' && sameIdentity(sampleIdentity, originalIdentity) && sampleText === SYNTHETIC_ARCHIVE_PROPOSAL && sha256(sampleText) === row.proposal_digest) { const stage = readVerifiedRecoveryFile(path.join(sampleDir, 'rollback.next'), stageIdentity); return stage?.content === SYNTHETIC_ARCHIVE_BASELINE ? 'rollback-not-applied' : 'stage-conflict'; }
    return 'target-conflict';
  } catch (error) { return error?.code === 'ENOENT' ? 'target-missing' : 'target-unverifiable'; }
}
function shortReason(error) {
  return (error instanceof Error ? error.message : String(error)).split(/[\r\n]/u)[0].slice(0, 180);
}
