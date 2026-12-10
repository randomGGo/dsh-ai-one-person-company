import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { hasUnfinishedLiveQueueCheckpoint, readLiveUpdateHold } from '../src/shared/live-update-hold.mjs';
import { coldSchemaEffect } from '../src/shared/update-schema.mjs';
import { assetHashes, boundPluginRootContract, hash, INSTALL_ASSETS, installedPluginAssets, requireDirectory, requireFile, UPDATE_ARTIFACT_LAYOUT_VERSION } from './safe-start-layout.mjs';

const TERMINAL = new Set(['accepted', 'rolled-back']);
const PHASES = new Set(['prepared', 'verifying', 'awaiting-shutdown', ...TERMINAL]);
const HEX = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const RECOVERY_BLOCK_BY_ERROR = new Map([
  ['safe-start-boot-configuration-changed', 'boot-configuration-changed'],
  ['safe-start-global-schedule-needs-review', 'boot-configuration-changed'],
  ['safe-start-profile-unknown', 'boot-configuration-changed'],
  ['safe-start-profile-patch-unknown', 'boot-configuration-changed'],
  ['safe-start-plugin-layout-changed', 'plugin-layout-changed'],
  ['safe-start-plugin-entry-invalid', 'plugin-layout-changed'],
  ['safe-start-host-changed', 'host-installation-changed'],
  ['safe-start-asset-set-changed', 'assets-unverified'],
  ['safe-start-asset-readback-mismatch', 'assets-unverified'],
  ['safe-start-current-assets-unrecognized', 'assets-unverified'],
  ['safe-start-failed-assets-already-exist', 'assets-unverified'],
]);

export function ensureDirectory(directory) {
  try { fs.mkdirSync(directory); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  requireDirectory(directory);
}

function exists(file) {
  try { fs.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function writeJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx');
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}

function matches(hashes, expected) {
  return INSTALL_ASSETS.every((file) => hashes[file] === expected[file]);
}

function verifyAssets(directory, expected) {
  if (!matches(assetHashes(directory), expected)) throw new Error('safe-start-asset-readback-mismatch');
}

function copyAssets(from, to, expected) {
  fs.mkdirSync(to);
  for (const file of INSTALL_ASSETS) {
    fs.writeFileSync(path.join(to, file), fs.readFileSync(path.join(from, file)), { flag: 'wx', flush: true });
  }
  verifyAssets(to, expected);
}

function cleanDatabase(report) {
  return report?.integrity === 'ok' && report.foreignKeys === 0 && HEX.test(report.schemaHash ?? '')
    && HEX.test(report.dataHash ?? '') && Array.isArray(report.blockers) && report.blockers.length === 0;
}

const migrationDefinition = (migration) => coldSchemaEffect(migration?.databaseSchemaEffect ?? 'ceo-storage-additive');

function validStorageMigration(migration) {
  return Boolean(migrationDefinition(migration)) && HEX.test(migration?.schemaHash ?? '')
    && HEX.test(migration?.migratedSchemaHash ?? '') && migration.schemaHash !== migration.migratedSchemaHash;
}

function matchesMigratedSchema(report, migration) {
  const { reportPrefix, tables } = migrationDefinition(migration);
  return report.schemaHash === migration.migratedSchemaHash && report[reportPrefix + 'Tables'] === tables
    && report[reportPrefix + 'BaselineSchemaHash'] === migration.schemaHash
    && HEX.test(report[reportPrefix + 'BaselineDataHash'] ?? '');
}

function matchesOriginalSchema(report, policy) {
  return report.schemaHash === policy.schemaHash && report[migrationDefinition(policy).reportPrefix + 'Tables'] === 0;
}

function sameBaselineData(before, after, migration) {
  if (!migration || before.schemaHash === after.schemaHash) return before.dataHash === after.dataHash;
  return before.dataHash === after[migrationDefinition(migration).reportPrefix + 'BaselineDataHash'];
}

function eligible(candidate, installed, rootContractHash, direct = false) {
  const policy = candidate.manifest.installPolicy;
  return policy?.formatVersion === 1
    && (policy.databaseSchemaEffect === 'none' || (direct && validStorageMigration(policy)))
    && policy.onFailure === 'asset-only-rollback-preserve-database'
    && policy.previousVersion === installed.version && policy.previousCommit === installed.commit
    && policy.rootContractHash === rootContractHash && HEX.test(policy.schemaHash ?? '');
}

function readJournal(file, pluginRoot) {
  if (!exists(file)) return null;
  requireFile(file, 32 * 1024);
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (value?.formatVersion !== 1 || !UUID.test(value.id ?? '') || !PHASES.has(value.phase) || value.pluginRoot !== pluginRoot
    || !HEX.test(value.rootContractHash ?? '') || !HEX.test(value.bootConfigurationHash ?? '') || !cleanDatabase(value.database)
    || (value.artifactLayoutVersion !== undefined && value.artifactLayoutVersion !== UPDATE_ARTIFACT_LAYOUT_VERSION)
    || !/^sha256:[a-f0-9]{64}$/.test(value.archiveDigest ?? '')
    || (value.schemaMigration !== undefined && (!value.directRelease || !validStorageMigration(value.schemaMigration)
      || !(matchesOriginalSchema(value.database, value.schemaMigration) || matchesMigratedSchema(value.database, value.schemaMigration))))
    || ![value.previousAssets, value.candidateAssets].every((hashes) => hashes
      && INSTALL_ASSETS.every((name) => HEX.test(hashes[name] ?? '')))) throw new Error('safe-start-journal-invalid');
  return value;
}

export async function withUpdateLock(layout, run) {
  requireDirectory(layout.stateDir);
  const control = path.join(layout.stateDir, 'safe-start');
  ensureDirectory(control);
  const lockFile = path.join(control, 'launcher-lock.sqlite');
  if (exists(lockFile)) requireFile(lockFile, 1024 * 1024);
  const lock = new DatabaseSync(lockFile);
  try {
    lock.exec('PRAGMA busy_timeout=0');
    try { lock.exec('BEGIN IMMEDIATE'); } catch (error) {
      if (error.errcode === 5 || /database is locked/i.test(error.message)) return { status: 'launcher-already-running' };
      throw error;
    }
    return await run(control);
  } finally { lock.close(); }
}

export function runSafeStart({ layout, system, direct = false }) {
  return withUpdateLock(layout, (control) => {
    if (readLiveUpdateHold(layout.stateDir) || hasUnfinishedLiveQueueCheckpoint(layout.stateDir)) return { status: 'live-update-recovery-pending' };
    return runLocked(layout, system, control, direct);
  });
}

export { copyAssets, cleanDatabase, eligible, exists, matches, verifyAssets, writeJson };

export function hasPendingSafeStart(control, pluginRoot) {
  const journal = readJournal(path.join(control, 'active.json'), pluginRoot);
  return Boolean(journal && !TERMINAL.has(journal.phase));
}

async function runLocked(layout, system, control, direct) {
  const journalFile = path.join(control, 'active.json');
  const previousRun = readJournal(journalFile, layout.pluginRoot);
  const recovering = previousRun && !TERMINAL.has(previousRun.phase);
  if ((await system.listProcesses()).length) return { status: recovering ? 'rollback-pending-dsh-running' : 'already-running' };
  const dist = path.join(layout.pluginRoot, 'dist');
  const runs = path.join(control, 'runs');
  const artifactRuns = path.join(layout.pluginRoot, 'update-runs');
  const getRunPaths = ({ id, artifactLayoutVersion }) => {
    const run = path.join(runs, id);
    const artifacts = artifactLayoutVersion ? path.join(artifactRuns, `safe-start-${id}`) : run;
    const swapRoot = artifactLayoutVersion ? artifacts : layout.pluginRoot;
    return { run, artifacts, backup: path.join(artifacts, 'assets'),
      incoming: path.join(swapRoot, `dist.safe-start-${id}.new`),
      previous: path.join(swapRoot, `dist.safe-start-${id}.old`),
      failed: path.join(swapRoot, `dist.safe-start-${id}.failed`),
      restore: path.join(swapRoot, `dist.safe-start-${id}.restore`) };
  };
  const assertStopped = async () => {
    if ((await system.listProcesses()).length) throw new Error('safe-start-dsh-reappeared');
  };
  const currentLayoutHash = () => boundPluginRootContract(layout);
  const installedIntegrityBlocked = (error) => ({ status: 'installed-integrity-blocked', reason: error.message });
  const assertUpdateLayout = async (rootContractHash, expectedBootConfigurationHash = null) => {
    const bootConfigurationHash = await system.checkUpdateEnvironment();
    if (!HEX.test(bootConfigurationHash ?? '') || (expectedBootConfigurationHash && bootConfigurationHash !== expectedBootConfigurationHash)) {
      throw new Error('safe-start-boot-configuration-changed');
    }
    if (currentLayoutHash() !== rootContractHash) throw new Error('safe-start-plugin-layout-changed');
    return bootConfigurationHash;
  };
  const startCurrent = async (reason = null, verifyCurrent = null) => {
    if ((await system.listProcesses()).length) return { status: 'already-running' };
    try { verifyCurrent?.(); } catch (error) { return installedIntegrityBlocked(error); }
    return { status: 'started-current', pid: await system.startDsh(), ...(reason ? { reason } : {}) };
  };

  const pauseRecovery = (journal, recoveryBlock, reason, blockers = []) => {
    writeJson(journalFile, { ...journal, phase: 'awaiting-shutdown', recoveryBlock });
    return { status: 'rollback-blocked', runId: journal.id, reason, blockers };
  };

  async function rollback(journal) {
    try { return await restorePreviousAssets(journal); }
    catch (error) {
      const recoveryBlock = RECOVERY_BLOCK_BY_ERROR.get(error?.message);
      if (!recoveryBlock) throw error;
      return pauseRecovery(journal, recoveryBlock, error.message);
    }
  }

  async function restorePreviousAssets(journal) {
    const paths = getRunPaths(journal);
    const verifyLayout = () => assertUpdateLayout(journal.rootContractHash, journal.bootConfigurationHash);
    requireDirectory(paths.run);
    requireDirectory(paths.artifacts);
    await verifyLayout();
    await assertStopped();
    const inspect = () => system.inspectDatabase().catch(() => null);
    const migration = journal.schemaMigration;
    const canRestore = (live) => cleanDatabase(live) && (migration
      ? matchesMigratedSchema(live, migration) || (matchesOriginalSchema(journal.database, migration) && matchesOriginalSchema(live, migration))
      : live.schemaHash === journal.database.schemaHash);
    const blockRecovery = live => pauseRecovery(journal, cleanDatabase(live) ? 'schema-changed' : 'database-check-failed',
      'safe-start-database-needs-review', live?.blockers ?? []);
    const initial = await inspect();
    if (!canRestore(initial)) return blockRecovery(initial);

    verifyAssets(paths.backup, journal.previousAssets);
    const current = exists(dist) ? assetHashes(dist) : null;
    if (!current || !matches(current, journal.previousAssets)) {
      if (current && !matches(current, journal.candidateAssets)) throw new Error('safe-start-current-assets-unrecognized');
      let restore = paths.previous;
      if (!exists(restore)) {
        restore = paths.restore;
        if (!exists(restore)) copyAssets(paths.backup, restore, journal.previousAssets);
      }
      verifyAssets(restore, journal.previousAssets);
      const beforeSwitch = await inspect();
      if (!canRestore(beforeSwitch)) return blockRecovery(beforeSwitch);
      if (current) {
        if (exists(paths.failed)) throw new Error('safe-start-failed-assets-already-exist');
        await assertStopped();
        await verifyLayout();
        verifyAssets(dist, journal.candidateAssets);
        fs.renameSync(dist, paths.failed);
      }
      await assertStopped();
      await verifyLayout();
      verifyAssets(restore, journal.previousAssets);
      fs.renameSync(restore, dist);
    }

    const beforeStart = await inspect();
    if (!canRestore(beforeStart)) return blockRecovery(beforeStart);
    if ((await system.listProcesses()).length) return { status: 'rollback-pending-dsh-running', runId: journal.id };
    await verifyLayout();
    verifyAssets(dist, journal.previousAssets);
    const pid = await system.startDsh();
    const terminal = { ...journal, phase: 'rolled-back', finishedAt: new Date().toISOString(),
      observedDataChange: !sameBaselineData(journal.database, beforeStart, migration)
        || (migration !== undefined && beforeStart.rowCount !== journal.database.rowCount), databaseRestored: false };
    delete terminal.recoveryBlock;
    writeJson(journalFile, terminal);
    writeJson(path.join(paths.run, 'result.json'), terminal);
    return { status: 'assets-rolled-back', pid, runId: journal.id, observedDataChange: terminal.observedDataChange };
  }

  if (recovering) return direct ? { status: 'safe-start-recovery-pending' } : rollback(previousRun);

  const statePath = path.join(layout.stateDir, 'update-state.json');
  if (!direct && !exists(statePath)) return startCurrent();
  let installed;
  let rootContractHash;
  try {
    installed = installedPluginAssets(layout.pluginRoot);
    rootContractHash = currentLayoutHash();
  } catch (error) {
    return installedIntegrityBlocked(error);
  }
  const startVerifiedCurrent = (reason = null) => startCurrent(reason, () => {
    verifyAssets(dist, installed.hashes);
    if (currentLayoutHash() !== rootContractHash) throw new Error('safe-start-plugin-layout-changed');
  });
  const candidateUnavailable = (reason, releaseRetryAt) => direct
    ? { status: 'direct-update-unavailable', reason, ...(releaseRetryAt && { releaseRetryAt }) }
    : startVerifiedCurrent(reason);
  let candidate;
  try {
    const rolledBackDigest = previousRun?.phase === 'rolled-back' ? previousRun.archiveDigest : undefined;
    candidate = direct ? await system.readCandidate(installed.version, rolledBackDigest, installed.commit)
      : await system.readCandidate(installed.version, rolledBackDigest);
    if (!candidate) return candidateUnavailable(direct ? 'safe-start-candidate-previously-rolled-back' : null);
    if (rolledBackDigest && rolledBackDigest === candidate.archiveDigest) {
      return candidateUnavailable('safe-start-candidate-previously-rolled-back');
    }
    if (!eligible(candidate, installed, rootContractHash, direct)) return candidateUnavailable('safe-start-review-evidence-required');
  } catch (error) {
    return candidateUnavailable(error.message, error.releaseRetryAt);
  }

  const bootConfigurationHash = await assertUpdateLayout(rootContractHash);
  await assertStopped();
  const before = await system.inspectDatabase();
  if (!cleanDatabase(before)) return { status: 'startup-gate-blocked', blockers: before?.blockers ?? [] };
  const policy = candidate.manifest.installPolicy;
  const migration = coldSchemaEffect(policy.databaseSchemaEffect)
    ? { databaseSchemaEffect: policy.databaseSchemaEffect, schemaHash: policy.schemaHash, migratedSchemaHash: policy.migratedSchemaHash } : null;
  const preflightMatches = migration ? matchesOriginalSchema(before, migration) || matchesMigratedSchema(before, migration)
    : before.schemaHash === policy.schemaHash;
  if (!preflightMatches) return candidateUnavailable('safe-start-database-schema-unmatched');

  const id = randomUUID();
  ensureDirectory(runs);
  const artifactLayoutVersion = UPDATE_ARTIFACT_LAYOUT_VERSION;
  const paths = getRunPaths({ id, artifactLayoutVersion });
  ensureDirectory(artifactRuns);
  fs.mkdirSync(paths.run);
  fs.mkdirSync(paths.artifacts);
  copyAssets(dist, paths.backup, installed.hashes);
  const backup = await system.backupDatabase(path.join(paths.run, 'workbench-backup.sqlite3'));
  if (!cleanDatabase(backup) || backup.backupCreated !== true || backup.schemaHash !== before.schemaHash || backup.dataHash !== before.dataHash) {
    return { status: 'backup-not-accepted', runId: id, blockers: backup?.blockers ?? [] };
  }
  const candidateAssets = Object.fromEntries(INSTALL_ASSETS.map((name) => [name, hash(candidate.files.get(name))]));
  fs.mkdirSync(paths.incoming);
  for (const name of INSTALL_ASSETS) fs.writeFileSync(path.join(paths.incoming, name), candidate.files.get(name), { flag: 'wx', flush: true });
  verifyAssets(paths.incoming, candidateAssets);
  const journal = { formatVersion: 1, artifactLayoutVersion, id, phase: 'prepared', pluginRoot: layout.pluginRoot, rootContractHash, bootConfigurationHash,
    previousVersion: installed.version, nextVersion: candidate.manifest.package.version, archiveDigest: candidate.archiveDigest,
    ...(direct ? { directRelease: { tag: candidate.manifest.source.tagName, assetName: candidate.releaseAssetName,
      previousCommit: installed.commit, nextCommit: candidate.provenance.source.commit } } : {}),
    ...(migration && { schemaMigration: migration }),
    previousAssets: installed.hashes, candidateAssets, database: before, preparedAt: new Date().toISOString() };
  writeJson(path.join(paths.run, 'prepared.json'), journal);
  await assertUpdateLayout(rootContractHash, bootConfigurationHash);
  verifyAssets(dist, installed.hashes);
  const finalCheck = await system.inspectDatabase();
  if (!cleanDatabase(finalCheck) || finalCheck.schemaHash !== before.schemaHash || finalCheck.dataHash !== before.dataHash) {
    return { status: 'startup-gate-blocked', runId: id, blockers: finalCheck?.blockers ?? [] };
  }
  await assertStopped();
  writeJson(journalFile, journal);
  try {
    await assertStopped();
    await assertUpdateLayout(rootContractHash, bootConfigurationHash);
    fs.renameSync(dist, paths.previous);
    await assertStopped();
    await assertUpdateLayout(rootContractHash, bootConfigurationHash);
    fs.renameSync(paths.incoming, dist);
    verifyAssets(dist, candidateAssets);
    await assertStopped();
    await assertUpdateLayout(rootContractHash, bootConfigurationHash);
    writeJson(journalFile, { ...journal, phase: 'verifying' });
    const pid = await system.startDsh(id);
    const health = await system.waitForHealth({ challenge: id, runDir: paths.run, version: journal.nextVersion, hostHash: candidateAssets['index.mjs'] });
    await assertUpdateLayout(rootContractHash, bootConfigurationHash);
    const after = await system.inspectDatabase();
    if (!cleanDatabase(after) || (migration ? !matchesMigratedSchema(after, migration) : after.schemaHash !== before.schemaHash)
      || !sameBaselineData(before, after, migration)) throw new Error('safe-start-database-readback-changed');
    verifyAssets(dist, candidateAssets);
    if (!(await system.listProcesses()).includes(health.pid)) throw new Error('safe-start-verified-host-exited');
    const terminal = { ...journal, phase: 'accepted', finishedAt: new Date().toISOString(), health };
    writeJson(journalFile, terminal);
    writeJson(path.join(paths.run, 'result.json'), terminal);
    return { status: 'installed-readback-accepted', pid, runId: id, version: journal.nextVersion };
  } catch (error) {
    const observed = readJournal(journalFile, layout.pluginRoot);
    if (observed?.phase === 'accepted') throw error;
    const failed = { ...journal, phase: 'awaiting-shutdown', reason: error.message };
    writeJson(journalFile, failed);
    if ((await system.listProcesses()).length) return { status: 'rollback-pending-dsh-running', runId: id, reason: error.message };
    return rollback(failed);
  }
}
