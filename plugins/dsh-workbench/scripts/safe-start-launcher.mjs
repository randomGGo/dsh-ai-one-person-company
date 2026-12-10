import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument } from 'yaml';
import { hasUnfinishedLiveQueueCheckpoint, readLiveUpdateHold } from '../src/shared/live-update-hold.mjs';
import { readAsarEntry } from './asar-reader.mjs';
import { boundPluginRootContract, hash, installedPluginAssets, requireDirectory, requireFile, samePath } from './safe-start-layout.mjs';
import { createPluginUpdater, readAuthenticatedStagedUpdate, readDirectPublishedUpdate } from '../src/host/plugin-updater.mjs';
import { hasPendingSafeStart, runSafeStart, verifyAssets, withUpdateLock } from './safe-start-transaction.mjs';

const exec = promisify(execFile);
const helper = fileURLToPath(new URL('./safe-start-sqlite.py', import.meta.url));
export const PROCESS_SCAN = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$exe = $env:WORKBENCH_SAFE_START_DSH_EXE
$launcherPid = [int]$env:WORKBENCH_SAFE_START_LAUNCHER_PID
$root = [System.IO.Path]::GetDirectoryName($exe).TrimEnd('\') + '\'
$name = [System.IO.Path]::GetFileName($exe)
$asar = Join-Path $root 'resources\app.asar'
$rows = @(Get-CimInstance Win32_Process | Where-Object {
  $_.ProcessId -ne $launcherPid -and (
    $_.Name -eq $name -or
    ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)) -or
    ($_.CommandLine -and ($_.Name -eq 'node.exe' -or $_.Name -eq 'dsh.exe') -and
      $_.CommandLine.IndexOf($asar,[StringComparison]::OrdinalIgnoreCase) -ge 0)
  )
} | ForEach-Object { [int]$_.ProcessId })
ConvertTo-Json -InputObject ([PSCustomObject]@{
  pids = $rows
  userHome = [Environment]::GetEnvironmentVariable('DSH_HOME','User')
  machineHome = [Environment]::GetEnvironmentVariable('DSH_HOME','Machine')
}) -Compress
`;

function makeLayout(input) {
  if (!input || !path.isAbsolute(input.dshExecutable ?? '') || !path.isAbsolute(input.pluginRoot ?? '')
    || Object.keys(input).some((key) => !['dshExecutable', 'pluginRoot'].includes(key))) throw new Error('safe-start-config-invalid');
  const dshExecutable = path.resolve(input.dshExecutable);
  if (path.basename(dshExecutable).toLowerCase() !== 'deepseek harness.exe') throw new Error('safe-start-dsh-executable-invalid');
  if (process.env.DSH_HOME && !path.isAbsolute(process.env.DSH_HOME)) throw new Error('safe-start-dsh-home-conflict');
  const dshHome = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  const pluginRoot = path.resolve(input.pluginRoot);
  const stateDir = path.join(dshHome, 'workbench');
  requireFile(dshExecutable, 512 * 1024 * 1024);
  requireDirectory(dshHome);
  requireDirectory(stateDir);
  requireDirectory(pluginRoot);
  const profileDir = path.join(dshHome, 'profiles', 'desktop');
  return { dshExecutable, dshHome, pluginRoot, stateDir, profileDir, profilePlugin: path.join(profileDir, 'node_modules', '@local', 'dsh-workbench') };
}

function createWindowsSystem(layout) {
  const asar = path.join(path.dirname(layout.dshExecutable), 'resources', 'app.asar');
  const liveDatabase = path.join(layout.stateDir, 'dsh-workbench.sqlite3');
  const originalExe = requireFile(layout.dshExecutable, 512 * 1024 * 1024);
  const originalAsar = requireFile(asar, 512 * 1024 * 1024);
  let compatibility;
  async function scan() {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROCESS_SCAN], {
      windowsHide: true, timeout: 12_000, maxBuffer: 64 * 1024,
      env: { ...process.env, WORKBENCH_SAFE_START_DSH_EXE: layout.dshExecutable,
        WORKBENCH_SAFE_START_LAUNCHER_PID: String(process.pid) },
    });
    const value = JSON.parse(stdout);
    if (!Array.isArray(value.pids) || !value.pids.every((id) => Number.isSafeInteger(id) && id > 0)) throw new Error('safe-start-process-scan-unavailable');
    for (const configured of [value.userHome, value.machineHome]) {
      if (configured && (!path.isAbsolute(configured) || !samePath(path.resolve(configured), layout.dshHome))) throw new Error('safe-start-dsh-home-conflict');
    }
    return value.pids;
  }
  function checkHostFiles() {
    for (const [file, pinned] of [[layout.dshExecutable, originalExe], [asar, originalAsar]]) {
      const live = requireFile(file, 512 * 1024 * 1024);
      if (['dev', 'ino', 'size', 'mtimeMs'].some((key) => live[key] !== pinned[key])) throw new Error('safe-start-host-changed');
    }
  }
  async function inspect(...args) {
    const { stdout } = await exec('python', [helper, ...args], { windowsHide: true, timeout: 180_000, maxBuffer: 64 * 1024 });
    return JSON.parse(stdout);
  }
  function getUpdateCompatibility() {
    checkHostFiles();
    if (!compatibility) {
      const read = (name) => JSON.parse(readAsarEntry(asar, `dsh/node_modules/@deepseek-ai/${name}/package.json`)).version;
      compatibility = read('dsh-home-paths');
      if (!compatibility || read('dsh-typert-protocol') !== compatibility) throw new Error('safe-start-host-compatibility-unknown');
    }
    return compatibility;
  }
  return {
    listProcesses: scan,
    getUpdateCompatibility,
    async checkUpdateEnvironment() {
      checkHostFiles();
      // The global scheduler is outside the Workbench database and must also be inactive.
      const schedule = path.join(layout.dshHome, 'storages', 'schedule.json');
      const scheduleParent = path.dirname(schedule);
      try { requireDirectory(scheduleParent); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      try { fs.lstatSync(schedule); throw new Error('safe-start-global-schedule-needs-review'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      requireDirectory(layout.profileDir);
      const manifestPath = path.join(layout.profileDir, 'package.json');
      requireFile(manifestPath, 512 * 1024);
      const manifest = fs.readFileSync(manifestPath, 'utf8');
      if (!Array.isArray(JSON.parse(manifest.replace(/^\uFEFF/, '')).dsh?.profile?.bundles)) throw new Error('safe-start-profile-unknown');
      const patchPath = path.join(layout.profileDir, 'cordis.patch.yml');
      let patch = null;
      try {
        requireFile(patchPath, 512 * 1024);
        patch = fs.readFileSync(patchPath, 'utf8');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (patch !== null) {
        const document = parseDocument(patch);
        if (document.errors.length) throw new Error('safe-start-profile-patch-unknown');
        const rules = document.toJS({ maxAliasCount: 0 });
        if (!Array.isArray(rules) || rules.some((rule) => !rule || typeof rule.id !== 'string'
          || ['storage-json', 'storage-domain', 'schedule'].includes(rule.id))) throw new Error('safe-start-global-schedule-needs-review');
      }
      return hash(JSON.stringify([manifest, patch]));
    },
    inspectDatabase: () => inspect('inspect', liveDatabase),
    backupDatabase: (snapshot) => inspect('backup', liveDatabase, snapshot),
    async readCandidate(currentVersion, rolledBackDigest) {
      return readAuthenticatedStagedUpdate({ stateDir: layout.stateDir, pluginRoot: layout.pluginRoot, currentVersion,
        dshCompatibility: getUpdateCompatibility(), rolledBackDigest });
    },
    async startDsh(challenge) {
      checkHostFiles();
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.WORKBENCH_SAFE_START_CHALLENGE;
      if (challenge) env.WORKBENCH_SAFE_START_CHALLENGE = challenge;
      return new Promise((resolve, reject) => {
        const child = spawn(layout.dshExecutable, [], { cwd: path.dirname(layout.dshExecutable), detached: true, stdio: 'ignore', env });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(child.pid); });
      });
    },
    async waitForHealth({ challenge, runDir, version, hostHash }) {
      const file = path.join(runDir, 'host-ready.json');
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        let proof;
        try {
          requireFile(file, 4096);
          proof = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          await delay(700);
          continue;
        }
        if (proof.challenge !== challenge || proof.version !== version || proof.hostHash !== hostHash
          || compatibility !== proof.dshCompatibility || !Number.isSafeInteger(proof.pid) || !(await scan()).includes(proof.pid)) {
          throw new Error('safe-start-host-readback-invalid');
        }
        return { pid: proof.pid, version, hostHash };
      }
      throw new Error('safe-start-host-readback-timeout');
    },
  };
}

const STATUS_TEXT = {
  'safe-start-recovery-pending': '有一笔安全启动更新待恢复。请先使用原维护入口处理。',
  'preflight-ready': '本机环境和工作库预检通过。',
  'started-current': '已启动当前版本。',
  'already-running': 'DSH 正在运行。请在需要更新时正常退出，再打开此入口。',
  'launcher-already-running': '另一个工作台更新正在处理。',
  'live-update-recovery-pending': '运行中更新尚待恢复，已暂停安全启动。',
  'installed-readback-accepted': '更新已安装，启动回执和工作库核对通过。',
  'assets-rolled-back': '已恢复原插件资产，保留当前工作库。',
  'rollback-pending-dsh-running': '请正常退出 DSH，再用此入口处理未完成的更新。',
  'rollback-blocked': '工作库或运行状态需要复核，已暂停回退。',
  'installed-integrity-blocked': '当前插件资产或安装布局未能通过核对，已暂停安全启动。',
  'startup-gate-blocked': '启动检查发现待处理状态，已暂停更新。',
  'backup-not-accepted': '备份未通过核对，已暂停更新。',
  'update-prepare-dsh-or-recovery-active': 'DSH 已重新打开，或有待恢复的更新。请处理后再准备更新包。',
  'update-prepare-environment-changed': '准备期间插件或更新状态有变化。请重新核对后再试。',
  'update-release-baseline-mismatch': '这个更新包不适用于当前安装的工作台版本。',
  'update-no-compatible-baseline': '没有找到适用于当前安装的官方更新包。可在工作台版本页核对当前版本。',
  'update-prepare-stable-channel-required': '请在工作台的「版本与更新」选择稳定版渠道，退出 DSH 后再试。',
  'direct-update-unavailable': '直升已暂停。可以从原入口打开 DSH。',
  'update-direct-target-invalid': '请选择高于当前安装版本的正式发行。',
  'update-release-asset-missing': '这个发行没有适用于当前安装的直升包。',
  'update-release-digest-mismatch': '直升包与发行记录不一致，请核对后再试。',
  'safe-start-candidate-previously-rolled-back': '这个更新包已回退过。请等待新的更新包。',
  'update-http-403': 'GitHub 暂时无法受理更新查询。请稍后重试。',
  'update-http-429': '更新查询过于频繁。请稍后重试。',
  'update-release-rate-limited': 'GitHub 暂时限制更新查询。请稍后重试。',
};

export function formatSafeStartMessage(result) {
  if (result.status === 'release-prepared') {
    return `已为工作台 ${result.currentVersion} 准备好 ${result.version} 更新包。请重新打开 DSH，在「版本与更新」确认升级。`;
  }
  if (result.status === 'direct-update-unavailable') {
    if (result.reason === 'update-release-rate-limited') {
      const time = Date.parse(result.releaseRetryAt);
      const retry = Number.isFinite(time) ? `${new Date(time).toLocaleString('zh-CN')} 后可重试。` : '请稍后重试。';
      return `GitHub 暂时限制更新查询。直升停在查询阶段。${retry}可先从原入口打开 DSH，重试前再正常退出。`;
    }
    return `${STATUS_TEXT[result.status]} ${STATUS_TEXT[result.reason] ?? result.reason}`;
  }
  return STATUS_TEXT[result.status] ?? result.status;
}

export function prepareReleaseUpdate({ layout, system, tag, fetchImpl = globalThis.fetch }) {
  return withUpdateLock(layout, async (control) => {
    const blockedStatus = async () => {
      if ((await system.listProcesses()).length) return 'already-running';
      if (readLiveUpdateHold(layout.stateDir) || hasUnfinishedLiveQueueCheckpoint(layout.stateDir)) return 'live-update-recovery-pending';
      if (hasPendingSafeStart(control, layout.pluginRoot)) return 'safe-start-recovery-pending';
      return null;
    };
    const blocked = await blockedStatus();
    if (blocked) return { status: blocked };
    const rootContract = boundPluginRootContract(layout);
    const installed = installedPluginAssets(layout.pluginRoot);
    const dist = path.join(layout.pluginRoot, 'dist');
    const stateFile = path.join(layout.stateDir, 'update-state.json');
    const readStateDigest = () => {
      try {
        requireFile(stateFile, 512 * 1024);
        return hash(fs.readFileSync(stateFile));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
      }
    };
    const initialState = readStateDigest();
    const dshCompatibility = system.getUpdateCompatibility();
    const updater = createPluginUpdater({ stateDir: layout.stateDir, pluginRoot: layout.pluginRoot, currentVersion: installed.version,
      dshCompatibility, runningBuildTime: installed.buildTime, hostUrl: pathToFileURL(path.join(dist, 'index.mjs')).href, fetchImpl });
    try {
      const { staged } = await updater.preparePublishedUpdate(tag, async () => {
        if (await blockedStatus()) throw new Error('update-prepare-dsh-or-recovery-active');
        if (readStateDigest() !== initialState || boundPluginRootContract(layout) !== rootContract
          || system.getUpdateCompatibility() !== dshCompatibility) throw new Error('update-prepare-environment-changed');
        verifyAssets(dist, installed.hashes);
      });
      return { status: 'release-prepared', currentVersion: installed.version, version: staged.version, archiveDigest: staged.archiveDigest };
    } finally {
      await updater.close();
    }
  });
}

export function runDirectSafeStart({ layout, system, tag, fetchImpl = globalThis.fetch }) {
  return runSafeStart({ layout, direct: true, system: { ...system,
    readCandidate: (currentVersion, rolledBackDigest, currentCommit) => readDirectPublishedUpdate({ tag, currentVersion,
      currentCommit, rolledBackDigest, dshCompatibility: system.getUpdateCompatibility(), fetchImpl }),
  } });
}

export async function preflight(layout, system) {
  if ((await system.listProcesses()).length) return { status: 'already-running' };
  const rootContractHash = boundPluginRootContract(layout);
  const { version, commit } = installedPluginAssets(layout.pluginRoot);
  await system.checkUpdateEnvironment();
  if (readLiveUpdateHold(layout.stateDir) || hasUnfinishedLiveQueueCheckpoint(layout.stateDir)) return { status: 'live-update-recovery-pending' };
  const database = await system.inspectDatabase();
  if (database.integrity !== 'ok' || database.foreignKeys !== 0 || database.blockers.length) {
    return { status: 'startup-gate-blocked', blockers: database.blockers };
  }
  return { status: 'preflight-ready', version, commit, rootContractHash, schemaHash: database.schemaHash };
}

async function main() {
  if (process.platform !== 'win32') throw new Error('safe-start-windows-required');
  const args = process.argv.slice(2);
  const checkOnly = args[0] === '--check';
  if (checkOnly) args.shift();
  const prepareRelease = args[0] === '--prepare-release';
  const prepareNext = args[0] === '--prepare-next';
  const direct = args[0] === '--upgrade-to';
  if (prepareNext) args.shift();
  const tag = prepareRelease || direct ? args.splice(0, 2)[1] : null;
  if ((prepareRelease || direct) && (checkOnly || !/^v\d+\.\d+\.\d+$/.test(tag ?? ''))) throw new Error('safe-start-release-tag-invalid');
  if (prepareNext && checkOnly) throw new Error('safe-start-arguments-invalid');
  if (args.length > 1 || args[0]?.startsWith('--')) throw new Error('safe-start-arguments-invalid');
  const configFile = path.resolve(args[0] ?? fileURLToPath(new URL('./safe-start.local.json', import.meta.url)));
  requireFile(configFile, 8192);
  const layout = makeLayout(JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, '')));
  const system = createWindowsSystem(layout);
  const result = (prepareRelease || prepareNext) ? await prepareReleaseUpdate({ layout, system, tag })
    : direct ? await runDirectSafeStart({ layout, system, tag })
    : checkOnly ? await preflight(layout, system) : await runSafeStart({ layout, system });
  process.stdout.write(`${formatSafeStartMessage(result)}\n${JSON.stringify(result)}\n`);
  if (!['release-prepared', 'preflight-ready', 'started-current', 'installed-readback-accepted', 'assets-rolled-back'].includes(result.status) || result.reason) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`${STATUS_TEXT[error.message] ?? `安全启动停在需核对的状态。 ${error.message}`}\n`);
    process.exitCode = 1;
  });
}
