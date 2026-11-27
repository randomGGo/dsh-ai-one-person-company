import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument } from 'yaml';
import { readLiveUpdateHold } from '../src/shared/live-update-hold.mjs';
import { readAsarEntry } from './asar-reader.mjs';
import { boundPluginRootContract, hash, installedPluginAssets, requireDirectory, requireFile, samePath } from './safe-start-layout.mjs';
import { readAuthenticatedStagedUpdate } from '../src/host/plugin-updater.mjs';
import { runSafeStart } from './safe-start-transaction.mjs';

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
  return {
    listProcesses: scan,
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
      checkHostFiles();
      if (!compatibility) {
        const read = (name) => JSON.parse(readAsarEntry(asar, `dsh/node_modules/@deepseek-ai/${name}/package.json`)).version;
        compatibility = read('dsh-home-paths');
        if (!compatibility || read('dsh-typert-protocol') !== compatibility) throw new Error('safe-start-host-compatibility-unknown');
      }
      return readAuthenticatedStagedUpdate({ stateDir: layout.stateDir, currentVersion, dshCompatibility: compatibility, rolledBackDigest });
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
};

export async function preflight(layout, system) {
  if ((await system.listProcesses()).length) return { status: 'already-running' };
  const rootContractHash = boundPluginRootContract(layout);
  const { version, commit } = installedPluginAssets(layout.pluginRoot);
  await system.checkUpdateEnvironment();
  if (readLiveUpdateHold(layout.stateDir)) return { status: 'live-update-recovery-pending' };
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
  if (args.length > 1 || args[0]?.startsWith('--')) throw new Error('safe-start-arguments-invalid');
  const configFile = path.resolve(args[0] ?? fileURLToPath(new URL('./safe-start.local.json', import.meta.url)));
  requireFile(configFile, 8192);
  const layout = makeLayout(JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, '')));
  const system = createWindowsSystem(layout);
  const result = checkOnly ? await preflight(layout, system) : await runSafeStart({ layout, system });
  process.stdout.write(`${STATUS_TEXT[result.status] ?? result.status}\n${JSON.stringify(result)}\n`);
  if (!['preflight-ready', 'started-current', 'installed-readback-accepted', 'assets-rolled-back'].includes(result.status) || result.reason) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`安全启动停在需核对的状态。 ${error.message}\n`);
    process.exitCode = 1;
  });
}
