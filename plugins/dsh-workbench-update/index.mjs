import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { loadRuntimePackage } from '../dsh-workbench/src/host/runtime-sdk.mjs';
import { readAuthenticatedStagedUpdate } from '../dsh-workbench/src/host/plugin-updater.mjs';
import { hash, requireDirectory, requireFile, samePath } from '../dsh-workbench/scripts/safe-start-layout.mjs';
import { readLiveUpdateStatus, runLiveUpdate, waitForLiveUpdateRuntime } from '../dsh-workbench/scripts/live-update-transaction.mjs';
import { verifyAssets } from '../dsh-workbench/scripts/safe-start-transaction.mjs';
import { runExplicitLiveUpdateWithSafeRetry } from './safe-retry.mjs';

export const inject = ['typert', 'typertGateway', 'profileContext', 'hmr', 'loader'];

const WORKBENCH = '@local/dsh-workbench';
const COORDINATOR = '@local/dsh-workbench-update';
const SUPPORTED_DSH = '0.2.2-rc.5';
const helper = fileURLToPath(new URL('./safe-start-sqlite.py', import.meta.url));
const exec = promisify(execFile);
const normalizeReason = (error) => /^[a-z0-9-]{1,100}$/.test(error?.message ?? '') ? error.message : 'live-update-coordinator-failed';

function fileIdentity(file) {
  // Electron's patched fs presents app.asar as a directory. Pin its physical file identity.
  const originalFs = createRequire(import.meta.url)('original-fs');
  const normalized = path.resolve(file);
  const stat = originalFs.lstatSync(normalized);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 512 * 1024 * 1024
    || !samePath(originalFs.realpathSync(normalized), normalized)) throw new Error('live-update-runtime-file-unverified');
  return [normalized, stat.dev, stat.ino, stat.size, stat.mtimeMs];
}

function readOptionalFile(file) {
  try {
    requireFile(file, 512 * 1024);
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function desktopLayout(profile, homePath) {
  const dshHome = fs.realpathSync(homePath());
  const profileDir = path.join(dshHome, 'profiles', 'desktop');
  requireDirectory(profileDir);
  if (typeof profile?.dir !== 'string' || !samePath(fs.realpathSync(profile.dir), profileDir)
    || !path.isAbsolute(process.argv[3] ?? '') || !samePath(fs.realpathSync(process.argv[3]), profileDir)) {
    throw new Error('live-update-desktop-profile-required');
  }
  const profilePlugin = path.join(profileDir, 'node_modules', '@local', 'dsh-workbench');
  const pluginRoot = fs.realpathSync(profilePlugin);
  const stateDir = path.join(dshHome, 'workbench');
  requireDirectory(pluginRoot);
  requireDirectory(stateDir);
  return { pluginRoot, stateDir, profilePlugin, profileDir, dshHome };
}

function checkDesktopContext(layout) {
  const runtimeDir = process.argv[2];
  if (!path.isAbsolute(runtimeDir ?? '') || path.basename(runtimeDir) !== 'dsh'
    || path.basename(path.dirname(runtimeDir)) !== 'app.asar') throw new Error('live-update-desktop-runtime-unsupported');
  const asar = path.dirname(runtimeDir);
  const versions = { 'dsh-home-paths': SUPPORTED_DSH, 'dsh-typert-protocol': SUPPORTED_DSH,
    'dsh-hmr': SUPPORTED_DSH, 'dsh-api-gateway': SUPPORTED_DSH, 'cordis': '4.1.0', 'cordis-plugin-loader': '1.1.0' };
  for (const [name, version] of Object.entries(versions)) {
    const runtimePackage = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'node_modules', '@deepseek-ai', name, 'package.json'), 'utf8'));
    if (runtimePackage.name !== '@deepseek-ai/' + name || runtimePackage.version !== version) {
      throw new Error('live-update-desktop-runtime-unsupported');
    }
  }
  const manifest = readOptionalFile(path.join(layout.profileDir, 'package.json'));
  const bundles = JSON.parse(manifest?.replace(/^\uFEFF/, '') ?? 'null')?.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || !bundles.includes(WORKBENCH) || !bundles.includes(COORDINATOR)) {
    throw new Error('live-update-required-bundle-not-selected');
  }
  try {
    fs.lstatSync(path.join(layout.dshHome, 'storages', 'schedule.json'));
    throw new Error('live-update-global-schedule-needs-review');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const profilePatch = readOptionalFile(path.join(layout.profileDir, 'cordis.patch.yml'));
  const homePatch = readOptionalFile(path.join(layout.dshHome, 'cordis.patch.yml'));
  return { hostPid: process.pid, hash: hash(JSON.stringify([
    fileIdentity(process.execPath), fileIdentity(asar), layout.profileDir, manifest, profilePatch, homePatch,
  ])) };
}

async function reloadWorkbench(ctx, layout, hashes) {
  const { hmr, loader } = ctx;
  // The caller holds HMR's exclusive queue across the entire asset switch.
  // Plan replacement for the Workbench Host module rather than the profile.
  const entries = [...loader.entries()].filter((entry) => entry.options.name === WORKBENCH);
  const [entry] = entries;
  if (entries.length !== 1 || entry.options.id !== 'dsh-workbench' || entry.disabled) {
    throw new Error('live-update-workbench-entry-unsupported');
  }
  const dist = path.join(layout.pluginRoot, 'dist');
  const filename = path.join(dist, 'index.mjs');
  const url = pathToFileURL(fs.realpathSync(filename)).href;
  const previous = entry.fiber?.ctx.fiber;
  const plan = await hmr.planReplacement([url], [layout.pluginRoot + path.sep]);
  if (plan.pending.length || plan.evicted.size !== 1 || !plan.evicted.has(url)
    || [...plan.fibers].some((fiber) => fiber !== previous)
    || (previous?.state === 2 && !plan.fibers.has(previous))) {
    throw new Error('live-update-workbench-replacement-unsupported');
  }
  verifyAssets(dist, hashes);
  await hmr.stopPlanned(plan);
  if (entry.fiber?.state === 2) throw new Error('live-update-workbench-stop-unverified');
  verifyAssets(dist, hashes);
  await entry.init();
  const next = entry.fiber?.ctx.fiber;
  if (!next || next === previous) throw new Error('live-update-workbench-start-unverified');
  await next.await();
  if (next.state !== 2) throw new Error('live-update-workbench-start-unverified');
  hmr.files.refresh([url]);
  return { application: 'applied' };
}

function createSystem(ctx, peer, layout) {
  const invoke = (namespace, method, args = {}) => ctx.typertGateway.invoke({ namespace, method, args, peer });
  const readRuntime = () => invoke('workbench', 'getUpdateState');

  async function inspect(operation, destination, checkpointId = null) {
    requireFile(helper, 256 * 1024);
    const bundledPython = path.join(path.dirname(process.execPath), 'resources', 'runtime',
      'primary-runtime', 'dependencies', 'python', 'python.exe');
    // DSH on Windows supplies Python even when PATH contains only the Windows Store alias.
    const python = process.platform === 'win32' && fs.existsSync(bundledPython) ? bundledPython : 'python';
    const args = [helper, operation, path.join(layout.stateDir, 'dsh-workbench.sqlite3'), ...(destination ? [destination] : []),
      ...(checkpointId ? ['--live-checkpoint', checkpointId] : [])];
    const { stdout } = await exec(python, args, { windowsHide: true, timeout: 180_000, maxBuffer: 64 * 1024 });
    return JSON.parse(stdout);
  }

  return {
    checkUpdateEnvironment: () => checkDesktopContext(layout),
    inspectDatabase: (checkpointId) => inspect('inspect', null, checkpointId),
    backupDatabase: (destination, checkpointId) => inspect('backup', destination, checkpointId),
    updateQueueCheckpoint: ({ operationId, state, hostInstanceId }) => invoke('workbench', 'pageUpdateQueueCheckpoint', {
      input: { operationId, state }, hostInstanceId,
    }),
    readCandidate: (currentVersion) => readAuthenticatedStagedUpdate({ stateDir: layout.stateDir, pluginRoot: layout.pluginRoot,
      currentVersion, dshCompatibility: SUPPORTED_DSH }),
    readRuntime,
    async beginMaintenance({ operationId, hostInstanceId }) {
      const deadline = Date.now() + 5000;
      const args = { input: { operationId }, hostInstanceId };
      while (true) {
        try { return await invoke('workbench', 'pageBeginUpdateMaintenance', args); }
        catch (error) {
          if (error?.message !== 'workbench-update-product-action-in-progress' || Date.now() >= deadline) throw error;
        }
        await delay(150);
      }
    },
    endMaintenance: ({ operationId, hostInstanceId }) => invoke('workbench', 'pageEndUpdateMaintenance', {
      input: { operationId }, hostInstanceId,
    }),
    waitForRuntime: (expected) => waitForLiveUpdateRuntime(readRuntime, expected),
    withReloadLock: (operation) => ctx.hmr.runExclusive(operation),
    reloadPlugin: (hashes) => reloadWorkbench(ctx, layout, hashes),
  };
}

export async function apply(ctx) {
  const [{ Remote, TypertRemoteService }, { dshHomePath }] = await Promise.all([
    loadRuntimePackage('@deepseek-ai/dsh-typert-protocol'),
    loadRuntimePackage('@deepseek-ai/dsh-home-paths'),
  ]);
  let current = null;
  let result = null;
  const initializers = [];

  function start(peer, options) {
    if (current) return { status: 'running' };
    current = Promise.resolve().then(() => {
      const layout = desktopLayout(ctx.profileContext, dshHomePath);
      checkDesktopContext(layout);
      const system = createSystem(ctx, peer, layout);
      if (options.mode === 'recover') return runLiveUpdate({ layout, system, ...options });
      return runExplicitLiveUpdateWithSafeRetry({ expectedArchiveDigest: options.expectedArchiveDigest,
        attempt: (expectedArchiveDigest) => runLiveUpdate({ layout, system, expectedArchiveDigest }), wait: delay });
    });
    void current.then((value) => { result = value; },
      (error) => { result = { status: 'live-update-recovery-blocked', reason: normalizeReason(error) }; })
      .finally(() => { current = null; });
    return { status: 'running' };
  }

  class WorkbenchUpdateService extends TypertRemoteService {
    constructor(context) {
      super(context, 'workbenchUpdate', { namespace: 'workbenchUpdate' });
      for (const initialize of initializers) initialize.call(this);
    }

    requireOwner() {
      const peer = this.ctx.invocation?.peer;
      if (peer?.principal?.kind !== 'owner') throw new Error('owner-required');
      return peer;
    }

    getStatus() {
      this.requireOwner();
      if (current) return { status: 'running', recoveryRequired: false };
      let persisted;
      try {
        const layout = desktopLayout(ctx.profileContext, dshHomePath);
        persisted = readLiveUpdateStatus({ layout, hostPid: process.pid });
      } catch (error) {
        return { status: 'unavailable', recoveryRequired: false, reason: normalizeReason(error) };
      }
      if (persisted.recoveryRequired || persisted.status === 'recovery-unavailable') return persisted;
      if (!result) return persisted;
      return { status: result.status, recoveryRequired: false,
        ...(persisted.restoredArchiveDigest ? { restoredArchiveDigest: persisted.restoredArchiveDigest } : {}),
        ...(result.appliedBuildTime ? { appliedBuildTime: result.appliedBuildTime } : {}),
        ...(result.reason ? { reason: result.reason } : {}) };
    }

    applyStagedUpdate(expectedArchiveDigest) {
      const peer = this.requireOwner();
      if (typeof expectedArchiveDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(expectedArchiveDigest)) {
        return { status: 'invalid-archive-digest', recoveryRequired: false, reason: 'invalid-archive-digest' };
      }
      return start(peer, { expectedArchiveDigest });
    }

    recoverUpdate() {
      return start(this.requireOwner(), { mode: 'recover' });
    }
  }

  for (const name of ['getStatus', 'applyStagedUpdate', 'recoverUpdate']) {
    Remote(name)(WorkbenchUpdateService.prototype[name], {
      kind: 'method', name, static: false, private: false,
      addInitializer(initializer) { initializers.push(initializer); },
    });
  }
  new WorkbenchUpdateService(ctx);
}
