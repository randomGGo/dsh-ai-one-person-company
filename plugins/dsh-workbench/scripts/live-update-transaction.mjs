import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { LIVE_UPDATE_PROTOCOL, LIVE_UPDATE_QUEUE_PROTOCOL, LIVE_UPDATE_ROTATION_PROTOCOL, liveUpdateHoldPath, readLiveUpdateHold } from '../src/shared/live-update-hold.mjs';
import { verifyReleaseProvenance, verifyReleaseProvenanceBytes } from './release-provenance.mjs';
import { assetHashes, boundPluginRootContract, hash, INSTALL_ASSETS, installedPluginAssets, requireDirectory, requireFile, UPDATE_ARTIFACT_LAYOUT_VERSION } from './safe-start-layout.mjs';
import { cleanDatabase, copyAssets, eligible, ensureDirectory, exists, hasPendingSafeStart, matches, verifyAssets, withUpdateLock, writeJson } from './safe-start-transaction.mjs';

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const HEX = /^[a-f0-9]{64}$/;
const BUILD = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const OUTCOMES = ['accepted', 'restored', 'cancelled'];
const QUIET_COUNTS = ['watches', 'operations', 'preparing', 'launching', 'activeCount'];

function validQueueCheckpoint(checkpoint) {
  const rotations = checkpoint?.rotations ?? [];
  return checkpoint?.version === LIVE_UPDATE_QUEUE_PROTOCOL && Number.isSafeInteger(checkpoint.count)
    && checkpoint.count >= 0 && Array.isArray(rotations) && checkpoint.count + rotations.length > 0
    && checkpoint.count + rotations.length <= 100 && HEX.test(checkpoint.digest ?? '')
    && rotations.every((item) => UUID.test(item?.handoffId ?? '') && HEX.test(item?.digest ?? ''))
    && new Set(rotations.map((item) => item.handoffId)).size === rotations.length;
}

function readJournal(file, pluginRoot) {
  if (!exists(file)) return null;
  requireFile(file, 32 * 1024);
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (value?.formatVersion !== 1 || !UUID.test(value.id ?? '') || value.pluginRoot !== pluginRoot
    || !['holding', 'switching', 'verified', 'finished'].includes(value.phase) || !Number.isSafeInteger(value.hostPid) || value.hostPid <= 0
    || ![value.contextHash, value.rootContractHash, value.schemaHash].every((item) => HEX.test(item ?? ''))
    || (value.artifactLayoutVersion !== undefined && value.artifactLayoutVersion !== UPDATE_ARTIFACT_LAYOUT_VERSION)
    || !/^sha256:[a-f0-9]{64}$/.test(value.archiveDigest ?? '')
    || ![value.previous, value.candidate].every((asset) => BUILD.test(asset?.buildTime ?? '')
      && INSTALL_ASSETS.every((name) => HEX.test(asset?.hashes?.[name] ?? '')))
    || value.previous.buildTime === value.candidate.buildTime
    || (value.rotationProtocol !== undefined && value.rotationProtocol !== LIVE_UPDATE_ROTATION_PROTOCOL)
    || (value.needsTaskReview !== undefined && (!Number.isSafeInteger(value.needsTaskReview) || value.needsTaskReview < 1 || value.needsTaskReview > 200))
    || (value.queueCheckpoint !== undefined && (!validQueueCheckpoint(value.queueCheckpoint)
      || (value.queueCheckpoint.rotations?.length && value.rotationProtocol !== LIVE_UPDATE_ROTATION_PROTOCOL)))
    || (['verified', 'finished'].includes(value.phase) && !OUTCOMES.includes(value.outcome))) throw new Error('live-update-journal-invalid');
  return value;
}

function buildTime(provenance) {
  if (provenance.build?.liveUpdateProtocol !== LIVE_UPDATE_PROTOCOL || !BUILD.test(provenance.build.startedAt ?? '')) {
    throw new Error('live-update-release-profile-unsupported');
  }
  return provenance.build.startedAt;
}

function snapshotCandidate(candidate) {
  const names = [...candidate.files.keys()].sort();
  if (names.join('\n') !== INSTALL_ASSETS.join('\n')) throw new Error('live-update-candidate-assets-invalid');
  const files = new Map([...candidate.files].map(([name, bytes]) => [name, Buffer.from(bytes)]));
  const provenance = verifyReleaseProvenanceBytes(files.get('release-provenance.json'), files.get('release-provenance.json.sha256'),
    (name) => files.get(name));
  if (provenance.package?.name !== '@local/dsh-workbench' || provenance.package.version !== candidate.manifest.package.version
    || provenance.source?.dirty !== false || !/^[a-f0-9]{40}$/.test(provenance.source.commit ?? '')) {
    throw new Error('live-update-candidate-source-invalid');
  }
  return { files, buildTime: buildTime(provenance), queueProtocol: provenance.build.liveUpdateQueueProtocol,
    rotationProtocol: provenance.build.liveUpdateRotationProtocol,
    hashes: Object.fromEntries([...files].map(([name, bytes]) => [name, hash(bytes)])) };
}

function onBuild(runtime, hostPid, target) {
  return runtime?.hostPid === hostPid && runtime.liveUpdateProtocol === LIVE_UPDATE_PROTOCOL
    && UUID.test(runtime.hostInstanceId ?? '') && runtime.runningBuildTime === target.buildTime;
}

function maintenanceActivity(runtime, operationId, checkpointQueue = false, checkpointRotations = false) {
  const maintenance = runtime?.maintenance;
  if (maintenance?.active !== true || maintenance.operationId !== operationId) return 'unknown';
  const activity = maintenance.execution;
  if (activity?.hasQueuedHandoffs === true && !checkpointQueue) return 'queued';
  if (typeof activity?.hasQueuedHandoffs !== 'boolean') return 'unknown';
  const counts = [maintenance.inFlightActions, ...QUIET_COUNTS.map((key) => activity[key])];
  if (counts.some((count) => !Number.isSafeInteger(count) || count < 0)) return 'unknown';
  if (counts.some((count) => count > 0)) return 'settling';
  return activity.hasQueuedHandoffs || checkpointRotations && activity.hasParkedRotations === true ? 'queued' : 'quiet';
}

function isQuiet(runtime, operationId) {
  return maintenanceActivity(runtime, operationId) === 'quiet';
}

function drainState(runtime, { hostPid, buildTime, operationId, hostInstanceId, previousInstanceId, checkpointQueue, checkpointRotations }) {
  if (!onBuild(runtime, hostPid, { buildTime })
    || (hostInstanceId && runtime.hostInstanceId !== hostInstanceId)
    || runtime.hostInstanceId === previousInstanceId) return 'unknown';
  return maintenanceActivity(runtime, operationId, checkpointQueue, checkpointRotations);
}

export async function waitForLiveUpdateRuntime(readRuntime, expected) {
  const deadline = Date.now() + 15_000;
  let runtime;
  while (Date.now() < deadline) {
    runtime = await readRuntime().catch(() => null);
    const state = drainState(runtime, expected);
    // The hold stops new scheduling. With checkpoint support, wait for active work to settle first.
    if (state === 'queued' || state === 'quiet') return runtime;
    await delay(150);
  }
  return runtime;
}

const safeReason = (error) => /^[a-z0-9-]{1,100}$/.test(error?.message ?? '') ? error.message : 'live-update-operation-failed';

export function readLiveUpdateStatus({ layout, hostPid }) {
  const file = path.join(layout.stateDir, 'safe-start', 'live-active.json');
  try {
    const journal = readJournal(file, layout.pluginRoot);
    const hold = readLiveUpdateHold(layout.stateDir);
    if (hold && (hold !== journal?.id || journal.phase === 'finished')) {
      return { status: 'recovery-unavailable', recoveryRequired: false, reason: 'live-update-hold-without-pending-journal' };
    }
    if (!journal) return { status: 'idle', recoveryRequired: false };
    if (journal.phase !== 'finished') return { status: 'recovery-required', recoveryRequired: true,
      reason: 'live-update-recovery-pending' };
    const restored = journal.outcome === 'restored' ? { restoredArchiveDigest: journal.archiveDigest } : {};
    if (hostPid !== undefined && journal.hostPid !== hostPid) return { status: 'idle', recoveryRequired: false, ...restored };
    return { status: journal.outcome, recoveryRequired: false, ...restored,
      ...(journal.outcome === 'accepted' ? { appliedBuildTime: journal.candidate.buildTime } : {}),
      ...(journal.needsTaskReview > 0 && { needsTaskReview: journal.needsTaskReview }),
      ...(journal.reason ? { reason: journal.reason } : {}) };
  } catch (error) {
    return { status: 'recovery-unavailable', recoveryRequired: false, reason: safeReason(error) };
  }
}

export function runLiveUpdate({ layout, system, expectedArchiveDigest, mode = 'apply' }) {
  if (!['apply', 'recover'].includes(mode)) throw new Error('live-update-mode-invalid');
  if (mode === 'apply' && !(typeof expectedArchiveDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(expectedArchiveDigest))) {
    return Promise.resolve({ status: 'invalid-archive-digest', reason: 'invalid-archive-digest' });
  }
  // The system adapter belongs to the caller, outside the Workbench plugin's lifecycle.
  return withUpdateLock(layout, async (control) => {
    if (hasPendingSafeStart(control, layout.pluginRoot)) return { status: 'safe-start-recovery-pending' };
    const file = path.join(control, 'live-active.json');
    const priorRun = readJournal(file, layout.pluginRoot);
    if (mode === 'recover' && (!priorRun || priorRun.phase === 'finished')) return { status: 'no-recovery-required' };
    if (mode === 'apply' && priorRun && priorRun.phase !== 'finished') {
      return { status: 'recovery-required', recoveryRequired: true, reason: 'live-update-recovery-pending' };
    }
    const dist = path.join(layout.pluginRoot, 'dist');
    const holdPath = liveUpdateHoldPath(layout.stateDir);
    const hold = () => readLiveUpdateHold(layout.stateDir);
    const artifactRuns = path.join(layout.pluginRoot, 'update-runs');
    const runPaths = ({ id, artifactLayoutVersion }) => {
      const root = path.join(control, 'live-' + id);
      const artifacts = artifactLayoutVersion ? path.join(artifactRuns, 'live-' + id) : root;
      const swapRoot = artifactLayoutVersion ? artifacts : layout.pluginRoot;
      return { root, artifacts, backup: path.join(artifacts, 'assets'), snapshot: path.join(root, 'workbench-backup.sqlite3'),
        incoming: path.join(swapRoot, 'dist.live-' + id + '.new'),
        previous: path.join(swapRoot, 'dist.live-' + id + '.old'),
        failed: path.join(swapRoot, 'dist.live-' + id + '.failed'),
        restore: path.join(swapRoot, 'dist.live-' + id + '.restore') };
    };
    async function assertContext(journal) {
      const context = await system.checkUpdateEnvironment();
      if (context.hash !== journal.contextHash || context.hostPid !== journal.hostPid
        || boundPluginRootContract(layout) !== journal.rootContractHash) throw new Error('live-update-context-changed');
    }
    async function inspect(journal) {
      const state = await system.inspectDatabase(journal.queueCheckpoint ? journal.id : undefined);
      if (!cleanDatabase(state) || state.schemaHash !== journal.schemaHash || !HEX.test(state.liveUpdateDataHash ?? '')) {
        throw new Error('live-update-workspace-not-ready');
      }
      return state;
    }
    function assertHold(journal) {
      if (hold() !== journal.id) throw new Error('live-update-hold-missing-or-changed');
    }
    async function reload(journal, target, previousInstanceId = null) {
      await assertContext(journal);
      assertHold(journal);
      verifyAssets(dist, target.hashes);
      const reply = await system.reloadPlugin(target.hashes);
      if (reply?.application !== 'applied') throw new Error('live-update-application-failed');
      const runtime = await system.waitForRuntime({ hostPid: journal.hostPid, buildTime: target.buildTime,
        operationId: journal.id, previousInstanceId });
      if (!onBuild(runtime, journal.hostPid, target) || !isQuiet(runtime, journal.id)
        || (journal.queueCheckpoint && runtime.liveUpdateQueueProtocol !== LIVE_UPDATE_QUEUE_PROTOCOL)
        || (journal.rotationProtocol && runtime.liveUpdateRotationProtocol !== journal.rotationProtocol)
        || runtime.hostInstanceId === previousInstanceId) throw new Error('live-update-host-readback-mismatch');
      return runtime;
    }
    async function finish(journal) {
      const target = journal.outcome === 'accepted' ? journal.candidate : journal.previous;
      await assertContext(journal);
      verifyAssets(dist, target.hashes);
      const runtime = await system.readRuntime();
      const persisted = hold();
      if (!onBuild(runtime, journal.hostPid, target) || typeof runtime.maintenance?.active !== 'boolean'
        || runtime.maintenance.active && runtime.maintenance.operationId !== journal.id
        || persisted && journal.outcome !== 'cancelled' && !isQuiet(runtime, journal.id)) {
        throw new Error('live-update-release-host-unverified');
      }
      if (persisted) {
        assertHold(journal);
        fs.unlinkSync(holdPath);
      }
      if (runtime.maintenance?.active === true) {
        await system.endMaintenance({ operationId: journal.id, hostInstanceId: runtime.hostInstanceId });
      }
      const checked = await system.readRuntime();
      if (!onBuild(checked, journal.hostPid, target) || checked.maintenance?.active !== false
        || checked.hostInstanceId !== runtime.hostInstanceId) throw new Error('live-update-release-readback-mismatch');
      let needsTaskReview = 0;
      if (journal.queueCheckpoint || journal.rotationProtocol && journal.outcome === 'cancelled') {
        if (checked.liveUpdateQueueProtocol !== LIVE_UPDATE_QUEUE_PROTOCOL || typeof system.updateQueueCheckpoint !== 'function'
          || journal.rotationProtocol && checked.liveUpdateRotationProtocol !== journal.rotationProtocol) {
          throw new Error('live-update-queue-checkpoint-host-unsupported');
        }
        // Recovery after a host restart binds the existing verified outcome to this host before asking it to consume the markers.
        writeJson(file, journal);
        const resumed = await system.updateQueueCheckpoint({ operationId: journal.id, state: 'resume', hostInstanceId: checked.hostInstanceId });
        if (resumed?.status !== 'settled') throw new Error('live-update-queue-checkpoint-resume-unverified');
        if (Number.isSafeInteger(resumed.needsReview) && resumed.needsReview > 0 && resumed.needsReview <= 200) needsTaskReview = resumed.needsReview;
      }
      const terminal = { ...journal, phase: 'finished', finishedAt: new Date().toISOString(), ...(needsTaskReview > 0 && { needsTaskReview }) };
      writeJson(file, terminal);
      return { status: journal.outcome, operationId: journal.id,
        ...(journal.outcome === 'accepted' ? { appliedBuildTime: target.buildTime } : {}),
        ...(needsTaskReview > 0 && { needsTaskReview }),
        ...(journal.reason ? { reason: journal.reason } : {}) };
    }
    async function restore(journal, reason) {
      await assertContext(journal);
      const current = exists(dist) ? assetHashes(dist) : null;
      const onPrevious = current && matches(current, journal.previous.hashes);
      const paths = runPaths(journal);
      const persisted = hold();
      if (persisted && persisted !== journal.id) throw new Error('live-update-hold-missing-or-changed');
      const switching = journal.phase === 'switching';
      if (switching) {
        assertHold(journal);
        await inspect(journal);
        if (!onPrevious) {
          requireDirectory(paths.artifacts);
          if (current && !matches(current, journal.candidate.hashes)) throw new Error('live-update-assets-unrecognized');
          const source = exists(paths.previous) ? paths.previous : paths.restore;
          if (!exists(source)) copyAssets(paths.backup, paths.restore, journal.previous.hashes);
          verifyAssets(source, journal.previous.hashes);
          if (current) {
            if (exists(paths.failed)) throw new Error('live-update-failed-assets-already-exist');
            fs.renameSync(dist, paths.failed);
          }
          fs.renameSync(source, dist);
        }
        const before = await system.readRuntime().catch(() => null);
        if (!onBuild(before, journal.hostPid, journal.previous)) await reload(journal, journal.previous, before?.hostInstanceId);
        await inspect(journal);
      } else if (!onPrevious) {
        throw new Error('live-update-hold-missing-or-changed');
      }
      const verified = { ...journal, phase: 'verified', outcome: switching ? 'restored' : 'cancelled', reason };
      writeJson(file, verified);
      return finish(verified);
    }

    function revert(error) {
      const observed = readJournal(file, layout.pluginRoot);
      if (observed.phase === 'verified') throw error;
      return restore(observed, safeReason(error));
    }

    try {
      if (priorRun && priorRun.phase !== 'finished') {
        // A new invocation can recover on a restarted DSH after confirming the same installation and profile.
        return await system.withReloadLock(async () => {
          const context = await system.checkUpdateEnvironment();
          if (context.hash !== priorRun.contextHash || !Number.isSafeInteger(context.hostPid) || context.hostPid <= 0) {
            throw new Error('live-update-context-changed');
          }
          const recovery = { ...priorRun, hostPid: context.hostPid };
          return recovery.phase === 'verified' ? finish(recovery) : restore(recovery, 'live-update-interrupted');
        });
      }
      if (mode === 'recover') return { status: 'no-recovery-required' };
      if (hold()) throw new Error('live-update-hold-without-journal');
      if (priorRun?.outcome === 'restored' && priorRun.archiveDigest === expectedArchiveDigest) {
        return { status: 'candidate-previously-restored' };
      }
      const installed = installedPluginAssets(layout.pluginRoot);
      const previousBuild = buildTime(verifyReleaseProvenance(path.join(dist, 'release-provenance.json')));
      const candidate = await system.readCandidate(installed.version);
      if (!candidate) return { status: 'no-candidate' };
      if (candidate.archiveDigest !== expectedArchiveDigest) {
        return { status: 'candidate-digest-mismatch', reason: 'candidate-digest-mismatch' };
      }
      const rootContractHash = boundPluginRootContract(layout);
      if (!eligible(candidate, installed, rootContractHash) || !/^sha256:[a-f0-9]{64}$/.test(candidate.archiveDigest ?? '')) {
        return { status: 'candidate-review-required' };
      }
      const next = snapshotCandidate(candidate);
      if (next.buildTime === previousBuild) return { status: 'same-build' };
      const context = await system.checkUpdateEnvironment();
      const runtime = await system.readRuntime();
      const previous = { buildTime: previousBuild, hashes: installed.hashes };
      if (!HEX.test(context.hash ?? '') || !Number.isSafeInteger(context.hostPid) || context.hostPid <= 0
        || !onBuild(runtime, context.hostPid, previous) || runtime.maintenance?.active !== false) {
        return { status: 'initial-host-unavailable' };
      }
      const checkpointQueue = typeof system.updateQueueCheckpoint === 'function'
        && runtime.liveUpdateQueueProtocol === LIVE_UPDATE_QUEUE_PROTOCOL
        && next.queueProtocol === LIVE_UPDATE_QUEUE_PROTOCOL;
      const checkpointRotations = checkpointQueue && runtime.liveUpdateRotationProtocol === LIVE_UPDATE_ROTATION_PROTOCOL
        && next.rotationProtocol === LIVE_UPDATE_ROTATION_PROTOCOL;
      let journal = { formatVersion: 1, artifactLayoutVersion: UPDATE_ARTIFACT_LAYOUT_VERSION, id: randomUUID(), phase: 'holding', pluginRoot: layout.pluginRoot,
        hostPid: context.hostPid, contextHash: context.hash, rootContractHash, previous,
        candidate: { buildTime: next.buildTime, hashes: next.hashes },
        archiveDigest: candidate.archiveDigest, schemaHash: candidate.manifest.installPolicy.schemaHash,
        ...(checkpointRotations && { rotationProtocol: LIVE_UPDATE_ROTATION_PROTOCOL }) };
      const paths = runPaths(journal);
      ensureDirectory(artifactRuns);
      fs.mkdirSync(paths.root);
      fs.mkdirSync(paths.artifacts);
      copyAssets(dist, paths.backup, previous.hashes);
      writeJson(file, journal);
      writeJson(holdPath, { version: LIVE_UPDATE_PROTOCOL, operationId: journal.id,
        ...(checkpointRotations && { rotationProtocol: LIVE_UPDATE_ROTATION_PROTOCOL }) });
      let before;
      try {
        await system.beginMaintenance({ operationId: journal.id, hostInstanceId: runtime.hostInstanceId });
        const waitInput = { hostPid: journal.hostPid, buildTime: previousBuild, operationId: journal.id,
          hostInstanceId: runtime.hostInstanceId, checkpointQueue, checkpointRotations };
        const held = await system.waitForRuntime(waitInput);
        const drain = drainState(held, waitInput);
        if (drain === 'settling') throw new Error('live-update-settling-tasks');
        if (drain === 'queued' && checkpointQueue) {
          const request = { operationId: journal.id, hostInstanceId: runtime.hostInstanceId };
          const proof = await system.updateQueueCheckpoint({ ...request, state: 'plan' });
          if (!validQueueCheckpoint(proof) || proof.rotations?.length && !checkpointRotations) throw new Error('live-update-queue-checkpoint-unavailable');
          journal = { ...journal, queueCheckpoint: proof };
          writeJson(file, journal);
          const parked = await system.updateQueueCheckpoint({ ...request, state: 'park' });
          if (!validQueueCheckpoint(parked) || parked.digest !== proof.digest || parked.count !== proof.count
            || JSON.stringify(parked.rotations) !== JSON.stringify(proof.rotations)
            || drainState(await system.readRuntime(), { ...waitInput, checkpointRotations: false }) !== 'quiet') throw new Error('live-update-queue-checkpoint-changed');
        } else if (drain === 'queued') throw new Error('live-update-queued-handoffs');
        else if (drain !== 'quiet') throw new Error('live-update-work-or-host-not-ready');
        before = await inspect(journal);
        const backup = await system.backupDatabase(paths.snapshot, journal.queueCheckpoint ? journal.id : undefined);
        if (!cleanDatabase(backup) || backup.backupCreated !== true || backup.schemaHash !== journal.schemaHash || backup.dataHash !== before.dataHash) {
          throw new Error('live-update-backup-not-accepted');
        }
        fs.mkdirSync(paths.incoming);
        for (const [name, bytes] of next.files) fs.writeFileSync(path.join(paths.incoming, name), bytes, { flag: 'wx', flush: true });
        verifyAssets(paths.incoming, next.hashes);
      } catch (error) {
        return await system.withReloadLock(() => revert(error));
      }
      // Publish and, in case of failure, restore assets before another HMR
      // operation can observe a half-applied or rejected Workbench build.
      return await system.withReloadLock(async () => {
        try {
          await assertContext(journal);
          const final = await inspect(journal);
          const last = await system.readRuntime();
          if (final.dataHash !== before.dataHash || !onBuild(last, journal.hostPid, previous)
            || last.hostInstanceId !== runtime.hostInstanceId || !isQuiet(last, journal.id)) throw new Error('live-update-workspace-changed');
          verifyAssets(dist, previous.hashes);
          verifyAssets(paths.incoming, next.hashes);
          assertHold(journal);
          writeJson(file, { ...journal, phase: 'switching' });
          fs.renameSync(dist, paths.previous);
          fs.renameSync(paths.incoming, dist);
          await reload(journal, journal.candidate, runtime.hostInstanceId);
          if ((await inspect(journal)).liveUpdateDataHash !== before.liveUpdateDataHash) {
            throw new Error('live-update-workspace-changed-after-reload');
          }
          const verified = { ...journal, phase: 'verified', outcome: 'accepted' };
          writeJson(file, verified);
          return await finish(verified);
        } catch (error) {
          return revert(error);
        }
      });
    } catch (error) {
      return { status: 'live-update-recovery-blocked', reason: safeReason(error) };
    }
  });
}
