import path from 'node:path';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const clientDir = path.join(repoRoot, 'plugins/dsh-workbench/src/client');
const EDGE_PATH = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const clientPackage = JSON.parse(await fs.readFile(path.join(clientDir, '../../package.json'), 'utf8'));
const currentReleaseNotes = JSON.parse(await fs.readFile(path.join(clientDir, '../release/current.json'), 'utf8'));
const CLIENT_BUILD_TIME = '2026-11-20T00:00:00.000Z';
const UPDATE_POLL_INTERVAL = 750;
const UPDATE_POLL_LIMIT = 40;
let browser;
let browserProcessEvidence;

function readLaunchedEdgeProcess(parentPid) {
  const script = `$p=Get-CimInstance Win32_Process -Filter "ParentProcessId=${parentPid} AND Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*--remote-debugging-pipe*' } | Select-Object -First 1 ProcessId,ParentProcessId,CreationDate; $p | ConvertTo-Json -Compress`;
  const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim();
  return {
    parentPid,
    observedAt: new Date().toISOString(),
    identification: "Win32_Process msedge.exe with ParentProcessId equal to the Vitest test process and --remote-debugging-pipe in CommandLine",
    processInfo: output ? JSON.parse(output) : null,
  };
}

async function bundleHarness() {
  const result = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { flushSync } from 'react-dom';
        import { createRoot } from 'react-dom/client';
        import { LocalReleaseCenter } from './LocalReleaseCenter.jsx';
        import { WorkbenchBuildGate } from './WorkbenchBuildGate.jsx';
        let root;
        window.mountReleaseCenter = (adapter, active = true, onOpenUpdateQueueTask) => {
          root ??= createRoot(document.getElementById('root'));
          flushSync(() => root.render(React.createElement(LocalReleaseCenter, { adapter, active, preview: false,
            archiveWorkspaceCapability: false, onOpenUpdateQueueTask })));
        };
        window.unmountReleaseCenter = () => { flushSync(() => root?.unmount()); root = null; };
        window.mountBuildGate = (adapter) => {
          root ??= createRoot(document.getElementById('root'));
          flushSync(() => root.render(React.createElement(WorkbenchBuildGate, {
            clientBuildTime: __WORKBENCH_BUILT_AT__, readUpdateState: adapter.getUpdateState, liveUpdate: adapter.liveUpdate,
          }, (withHost) => React.createElement('div', null,
            React.createElement('input', { 'aria-label': '工作台草稿' }),
            React.createElement('button', { type: 'button' }, '工作台任务操作'),
            React.createElement('button', { ref: () => {
              window.tryWorkbenchAction = () => withHost(async (hostInstanceId) => {
                const state = await adapter.checkForUpdates();
                if (hostInstanceId !== state.hostInstanceId) throw new Error('workbench-host-instance-changed');
                if (state.maintenance?.active) throw new Error('workbench-update-maintenance-active');
                return hostInstanceId;
              }).catch(error => error.message);
            } }, '模拟保存')))));
        };
        window.releaseAdapters = {};
        window.makeReleaseAdapter = (name) => window.releaseAdapters[name] ??= ({
            getUpdateState: () => window.bridgeGetUpdateState(name),
            checkForUpdates: () => window.bridgeCheckForUpdates(name),
            setUpdateChannel: () => window.bridgeGetUpdateState(name),
            importOfflineUpdatePackage: () => window.bridgeGetUpdateState(name),
          });
      `,
      resolveDir: clientDir,
      sourcefile: 'release-center-test-harness.jsx',
      loader: 'jsx',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"test"', __WORKBENCH_BUILT_AT__: JSON.stringify(CLIENT_BUILD_TIME) },
    loader: { '.css': 'empty' },
  });
  return result.outputFiles[0].text;
}

async function createHarness(adapterStates, held = new Map(), failures = new Set(), actionHeld = new Map()) {
  if (!browser) {
    const parentPid = process.pid;
    const launchStartedAt = new Date().toISOString();
    browser = await chromium.launch({ executablePath: EDGE_PATH, headless: true });
    browserProcessEvidence = { launchStartedAt, ...readLaunchedEdgeProcess(parentPid) };
    console.info(`EDGE_PROCESS_RECORD ${JSON.stringify(browserProcessEvidence)}`);
  }
  const context = await browser.newContext();
  const page = await context.newPage();
  const calls = new Map();
  const actionCalls = new Map();
  await page.exposeFunction('bridgeGetUpdateState', (name) => {
    calls.set(name, (calls.get(name) ?? 0) + 1);
    const pending = held.get(name);
    if (pending) {
      if (Array.isArray(pending)) {
        const next = pending.shift();
        if (pending.length === 0) held.delete(name);
        return next.promise;
      }
      held.delete(name);
      return pending.promise;
    }
    if (failures.has(name)) {
      failures.delete(name);
      throw new Error('synthetic status read failed');
    }
    return adapterStates.get(name);
  });
  await page.exposeFunction('bridgeCheckForUpdates', (name) => {
    actionCalls.set(name, (actionCalls.get(name) ?? 0) + 1);
    const pending = actionHeld.get(name);
    if (pending) {
      actionHeld.delete(name);
      return pending.promise;
    }
    return adapterStates.get(name);
  });
  await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
  await page.addScriptTag({ content: await bundleHarness() });
  return { context, page, calls, actionCalls };
}

async function openReleaseOptions(page) {
  const options = page.locator('.release-update > details.release-options');
  if (await options.count() && await options.getAttribute('open') === null) {
    await options.getByText('高级选项与诊断', { exact: true }).click();
  }
}

async function expectText(locator, expected) {
  await expect.poll(async () => locator.textContent(), { timeout: 4000 }).toContain(expected);
}

afterAll(async () => {
  await browser?.close();
});

describe('LocalReleaseCenter update lifecycle', () => {
  it('shows source failures separately from a verified version and downloads only after a separate action', async () => {
    const name = 'separate-version-check';
    const initial = { operationStatus: 'idle', channel: 'stable', currentVersion: '0.1.1',
      latest: { channel: 'stable', status: 'up-to-date', version: '0.1.1' }, lastCheckOutcome: 'failed', message: 'update-http-403' };
    const states = new Map([[name, initial]]);
    const actionHeld = new Map();
    const { context, page, calls, actionCalls } = await createHarness(states, new Map(), new Set(), actionHeld);
    let checks = 0;
    let failFirstCheck;
    try {
      await page.clock.install();
      await page.exposeFunction('refreshVersion', () => {
        checks++;
        if (checks === 1) return new Promise((_, reject) => { failFirstCheck = reject; });
        if (checks <= 3) throw new Error(['update-http-403', 'update-network-unavailable'][checks - 2]);
        const latestPublished = { version: '0.1.5', channel: 'stable' };
        if (checks === 4) return { ...initial, latest: null, latestPublished, lastCheckOutcome: 'checked', message: 'update-no-compatible-baseline' };
        const latest = { ...states.get(name), lastCheckOutcome: 'checked', updateAvailable: true, latestPublished,
          latest: { channel: 'stable', status: 'available', version: checks === 5 ? '0.1.2' : '0.1.3' } };
        states.set(name, latest);
        return latest;
      });
      await page.evaluate((key) => {
        const adapter = window.makeReleaseAdapter(key);
        adapter.refreshUpdateMetadata = window.refreshVersion;
        window.mountReleaseCenter(adapter);
      }, name);
      const check = page.getByRole('button', { name: '检查更新', exact: true });
      const releaseStatus = page.locator('.release-metadata-feedback');
      const previousResult = page.locator('.release-previous-result');
      await expect.poll(() => check.isEnabled()).toBe(true);
      expect(await previousResult.count()).toBe(1);
      await expectText(previousResult, '上次更新记录 · 发行源拒绝访问');
      await openReleaseOptions(page);
      await page.getByRole('button', { name: '刷新本机状态' }).click();
      await expectText(page.locator('.release-update-readback'), '本机更新状态已刷新。');
      expect(await previousResult.textContent()).toContain('上次更新记录 · 发行源拒绝访问');
      expect(await releaseStatus.textContent()).toBe('');
      expect(calls.get(name)).toBe(2);
      expect(checks).toBe(0);
      await page.evaluate(() => { window.initialReleaseStatus = document.querySelector('.release-metadata-feedback'); });
      await check.press('Enter');
      const checkingProgress = page.getByRole('progressbar', { name: '正在检查更新…' });
      await checkingProgress.waitFor();
      expect(await checkingProgress.getAttribute('value')).toBeNull();
      expect(await check.isDisabled()).toBe(true);
      expect(await check.evaluate(el => el === document.activeElement)).toBe(true);
      expect(await releaseStatus.evaluate(el => el === window.initialReleaseStatus)).toBe(true);
      await page.keyboard.press('Space');
      failFirstCheck(new Error('update-http-404'));
      await expectText(page.locator('.release-metadata-feedback'), '无法确认更新');
      expect(await previousResult.count()).toBe(0);
      expect(checks).toBe(1);
      expect(await check.evaluate(el => el === document.activeElement)).toBe(true);
      expect(await page.locator('.release-center').textContent()).not.toContain('当前版本暂无可用更新');
      expect(actionCalls.get(name) ?? 0).toBe(0);
      await check.click();
      await expectText(page.locator('.release-metadata-feedback'), '发行源拒绝访问');
      await check.click();
      await expectText(page.locator('.release-metadata-feedback'), '无法连接 GitHub');
      await check.click();
      await expectText(releaseStatus, '暂未找到可从当前版本安装的更新。');
      await expectText(page.locator('.release-version'), '当前安装 0.1.1');
      await expectText(page.locator('.release-version'), '最新稳定版 0.1.5');
      const legacyHelp = page.getByRole('link', { name: '查看保留数据的升级办法', exact: true });
      expect(await legacyHelp.isVisible()).toBe(true);
      expect(await page.locator('.release-version-actions').getByRole('link', { name: '查看保留数据的升级办法' }).count()).toBe(1);
      expect(await legacyHelp.getAttribute('href')).toBe('https://github.com/randomGGo/dsh-ai-one-person-company#旧版本保留数据升级');
      expect(await page.getByRole('button', { name: '下载更新', exact: true }).count()).toBe(0);
      await check.click();
      await expectText(page.locator('.release-metadata-feedback'), '可先更新到 0.1.2。');
      await expectText(page.locator('.release-version'), '最新稳定版 0.1.5');
      expect(await legacyHelp.count()).toBe(0);
      expect(actionCalls.get(name) ?? 0).toBe(0);
      let finishDownload;
      actionHeld.set(name, { promise: new Promise((resolve) => { finishDownload = resolve; }) });
      const download = page.getByRole('button', { name: '下载更新', exact: true });
      expect(await page.getByRole('button', { name: '下载更新' }).isVisible()).toBe(true);
      await download.press('Enter');
      await expect.poll(() => actionCalls.get(name)).toBe(1);
      expect(await download.isEnabled()).toBe(false);
      expect(await download.evaluate(el => el === document.activeElement)).toBe(true);
      await page.keyboard.press('Enter');
      await page.getByRole('progressbar', { name: '正在准备下载…' }).waitFor();
      const working = { ...states.get(name), operationStatus: 'checking', message: '正在检查所选渠道的更新。' };
      states.set(name, { ...working, operationPhase: 'downloading', downloadProgress: { receivedBytes: 36, totalBytes: 100 } });
      await page.clock.runFor(1500);
      const downloadProgress = page.getByRole('progressbar', { name: '正在下载更新…' });
      await downloadProgress.waitFor();
      expect(await downloadProgress.getAttribute('value')).toBe('36');
      expect(await download.isEnabled()).toBe(false);
      expect(await page.locator('.release-update').textContent()).not.toContain(working.message);
      states.set(name, { ...working, operationPhase: 'verifying' });
      await page.clock.runFor(1500);
      const verifyingProgress = page.getByRole('progressbar', { name: '正在检查下载的文件…' });
      await verifyingProgress.waitFor();
      expect(await verifyingProgress.getAttribute('value')).toBeNull();
      const staged = { ...states.get(name), operationStatus: 'idle', operationPhase: null,
        staged: { version: '0.1.3', channel: 'stable', status: 'pending-safe-install',
          sourceVerification: 'github-release-metadata-and-asset-digest', archiveDigest: `sha256:${'0'.repeat(64)}`,
          receipt: { reviewedRecovery: true, dshCompatibility: '0.2.2-rc.5' } },
        dshCompatibility: '0.2.2-rc.5', stagedVersionRelation: 'newer',
        latest: { channel: 'stable', version: '0.1.3', status: 'downloaded-and-verified' },
        message: '更新包已暂存，通过 Release 来源、包内完整性和兼容性检查。' };
      states.set(name, staged);
      finishDownload(staged);
      await expectText(page.locator('.release-update-stage-summary'), '已下载 0.1.3');
      expect(await page.getByRole('progressbar').count()).toBe(0);
      expect(await page.getByText(staged.message, { exact: true }).count()).toBe(0);
      expect(await releaseStatus.textContent()).toBe('');
      expect(await download.count()).toBe(0);
      expect(await check.evaluate(el => el === document.activeElement)).toBe(true);
      expect(await page.locator('.release-version').textContent()).toContain(`当前安装 ${staged.currentVersion}`);

      await check.press('Enter');
      await page.getByRole('button', { name: '重新下载', exact: true }).waitFor();
      await expectText(page.locator('.release-update-stage-summary'), '已下载 0.1.3');
      expect(await releaseStatus.textContent()).toBe('');
      expect(actionCalls.get(name)).toBe(1);
    } finally {
      await context.close();
    }
  }, 10000);

  it('withholds upgrading a restored archive after restart and offers a replacement of the same version', async () => {
    const name = 'restored-live-release';
    const restoredArchiveDigest = `sha256:${'a'.repeat(64)}`;
    const staged = { version: '1.1.0', channel: 'stable', status: 'pending-safe-install', archiveDigest: restoredArchiveDigest,
      sourceVerification: 'github-release-metadata-and-asset-digest', receipt: { reviewedRecovery: true, dshCompatibility: '0.2.1-rc.5' } };
    const state = { operationStatus: 'idle', channel: 'stable', currentVersion: '1.0.0',
      dshCompatibility: '0.2.1-rc.5', stagedVersionRelation: 'newer', staged };
    const states = new Map([[name, state]]);
    const { context, page } = await createHarness(states);
    const updates = [];
    try {
      await page.exposeFunction('readRestoredStatus', () => ({ status: 'idle', recoveryRequired: false, restoredArchiveDigest }));
      await page.exposeFunction('applyReplacementUpdate', value => { updates.push(value); });
      await page.evaluate((key) => {
        const adapter = window.makeReleaseAdapter(key);
        adapter.liveUpdate = { getStatus: window.readRestoredStatus, applyStagedUpdate: window.applyReplacementUpdate };
        window.mountReleaseCenter(adapter);
      }, name);
      const hint = page.locator('.release-update-stage [role="status"]');
      const upgrade = page.getByRole('button', { name: '升级到 1.1.0' });
      await expectText(hint, '此版本升级失败，已恢复旧版');
      expect(await upgrade.count()).toBe(0);
      states.set(name, { ...state, staged: { ...staged, archiveDigest: `sha256:${'b'.repeat(64)}` } });
      await openReleaseOptions(page);
      await page.getByRole('button', { name: '刷新本机状态' }).click({ timeout: 3000 });
      await expect.poll(() => upgrade.isEnabled()).toBe(true);
      expect(await hint.count()).toBe(0);
      expect(updates).toEqual([]);
    } finally { await context.close(); }
  });

  it('applies the displayed archive digest once and offers a page refresh after acceptance', async () => {
    const name = 'live-release';
    const digest = `sha256:${'a'.repeat(64)}`;
    const staged = { version: '1.1.0', channel: 'stable', status: 'pending-safe-install', archiveDigest: digest,
      sourceVerification: 'github-release-metadata-and-asset-digest', receipt: { reviewedRecovery: true, dshCompatibility: '0.2.1-rc.5' } };
    const state = { operationStatus: 'idle', channel: 'stable', currentVersion: '1.0.0',
      dshCompatibility: '0.2.1-rc.5', stagedVersionRelation: 'newer', staged };
    const { context, page } = await createHarness(new Map([[name, state]]));
    const updates = [];
    let status = { status: 'idle', recoveryRequired: false };
    let statusReads = 0;
    let dropUpgradeStatus = false;
    try {
      await page.exposeFunction('readLiveStatus', () => {
        if (++statusReads === 1) throw new Error('synthetic initial coordinator disconnect');
        if (dropUpgradeStatus) {
          dropUpgradeStatus = false;
          throw new Error('synthetic coordinator disconnect during upgrade');
        }
        return status;
      });
      let finishInstall;
      await page.exposeFunction('applyLiveUpdate', (value) => {
        updates.push(value);
        status = { status: 'running', recoveryRequired: false };
        dropUpgradeStatus = true;
        return new Promise((resolve) => { finishInstall = resolve; });
      });
      await page.evaluate((key) => {
        const adapter = window.makeReleaseAdapter(key);
        adapter.liveUpdate = { getStatus: window.readLiveStatus, applyStagedUpdate: window.applyLiveUpdate };
        window.mountReleaseCenter(adapter);
      }, name);
      const button = page.getByRole('button', { name: '升级到 1.1.0' });
      const retry = page.getByRole('button', { name: '刷新升级状态' });
      await expect.poll(() => retry.count()).toBe(1);
      await expectText(page.locator('.release-update-stage [role="status"]'), '暂时无法连接更新服务');
      expect(await button.isDisabled()).toBe(true);
      await retry.click();
      await expect.poll(() => button.isEnabled()).toBe(true);
      expect(statusReads).toBe(2);
      expect(updates).toEqual([]);
      await button.evaluate((element) => { element.click(); element.click(); });
      await expect.poll(() => updates).toEqual([digest]);
      await expect.poll(() => button.isDisabled()).toBe(true);
      const installing = page.getByRole('progressbar', { name: '正在升级，工作台将短暂不可用。' });
      await installing.waitFor();
      expect(await installing.getAttribute('value')).toBeNull();
      finishInstall(status);
      await expectText(page.locator('.release-update-stage [role="status"]'), '暂时无法确认升级结果');
      status = { status: 'accepted', recoveryRequired: false };
      await page.getByRole('button', { name: '刷新 DSH 页面' }).waitFor({ timeout: 3500 });
      expect(await button.count()).toBe(0);
      expect(updates).toEqual([digest]);
    } finally { await context.close(); }
  });


  it('downloads and applies the confirmed online version from one upgrade click', async () => {
    const name = 'one-click-online-update';
    const digest = `sha256:${'a'.repeat(64)}`;
    const available = { operationStatus: 'idle', channel: 'stable', currentVersion: '1.0.0',
      latest: { version: '1.1.0', channel: 'stable', status: 'available' }, lastCheckOutcome: 'checked', updateAvailable: true,
      dshCompatibility: '0.2.2-rc.5' };
    const staged = { ...available, updateAvailable: false, stagedVersionRelation: 'newer',
      latest: { ...available.latest, status: 'downloaded-and-verified' },
      staged: { version: '1.1.0', channel: 'stable', status: 'pending-safe-install', archiveDigest: digest,
        sourceVerification: 'github-release-metadata-and-asset-digest', receipt: { dshCompatibility: '0.2.2-rc.5', reviewedRecovery: true } } };
    const states = new Map([[name, available]]);
    const pendingDownload = Promise.withResolvers();
    const { context, page, actionCalls } = await createHarness(states, new Map(), new Set(), new Map([[name, pendingDownload]]));
    const applied = [];
    let status = { status: 'idle' };
    try {
      await page.exposeFunction('readOnlineInstallStatus', () => status);
      await page.exposeFunction('applyOnlineInstall', (digest) => {
        applied.push(digest);
        status = { status: 'accepted', recoveryRequired: false };
        return { status: 'running' };
      });
      await page.evaluate((key) => {
        const adapter = window.makeReleaseAdapter(key);
        adapter.refreshUpdateMetadata = adapter.getUpdateState;
        adapter.liveUpdate = { getStatus: window.readOnlineInstallStatus, applyStagedUpdate: window.applyOnlineInstall };
        window.mountReleaseCenter(adapter);
      }, name);
      await page.getByRole('button', { name: '升级到 1.1.0', exact: true }).click();
      await expect.poll(() => actionCalls.get(name)).toBe(1);
      expect(applied).toEqual([]);
      await page.getByRole('progressbar', { name: '正在准备下载…' }).waitFor();
      states.set(name, staged);
      pendingDownload.resolve(staged);
      await expect.poll(() => applied).toEqual([digest]);
      await page.getByRole('button', { name: '刷新 DSH 页面' }).waitFor();
      expect(await page.getByRole('button', { name: '升级到 1.1.0', exact: true }).count()).toBe(0);
    } finally { await context.close(); }
  });

  it('keeps idle coordinator checks under installation help and promotes an active recovery', async () => {
    const name = 'missing-update-coordinator';
    const { context, page, actionCalls } = await createHarness(new Map([[name, {
      operationStatus: 'idle', channel: 'stable',
    }]]));
    let coordinatorAvailable = false;
    let status = { status: 'live-update-recovery-blocked', recoveryRequired: true };
    try {
      await page.exposeFunction('readLiveStatus', () => {
        if (!coordinatorAvailable) throw new Error('synthetic coordinator not enabled');
        return status;
      });
      await page.exposeFunction('recoverLiveUpdate', () => (status = { status: 'restored', recoveryRequired: false }));
      await page.evaluate((key) => {
        const adapter = window.makeReleaseAdapter(key);
        adapter.liveUpdate = { getStatus: window.readLiveStatus, recoverUpdate: window.recoverLiveUpdate };
        window.mountReleaseCenter(adapter);
      }, name);
      const installHelp = page.locator('.release-install-help');
      const installStatus = page.locator('.release-install-action [role="status"]');
      await installHelp.getByText('安装与恢复', { exact: true }).waitFor();
      expect(await installStatus.isVisible()).toBe(false);
      const check = page.getByRole('button', { name: '检查并下载更新' });
      await check.click();
      await expect.poll(() => actionCalls.get(name)).toBe(1);
      await installHelp.locator('summary').press('Enter');
      await expectText(installStatus, '请在插件管理中确认更新协调插件已启用');
      coordinatorAvailable = true;
      await page.getByRole('button', { name: '刷新升级状态' }).click();
      const recover = page.getByRole('button', { name: '恢复工作台', exact: true });
      await recover.waitFor();
      expect(await installHelp.count()).toBe(0);
      await recover.press('Enter');
      await expectText(installStatus, '已恢复到上一个版本');
      expect(await check.isEnabled()).toBe(true);
    } finally { await context.close(); }
  });

  it('explains when pending task work prevents a live upgrade', async () => {
    const name = 'live-upgrade-work-in-progress';
    const { context, page } = await createHarness(new Map([[name, { operationStatus: 'idle', channel: 'stable' }]]));
    try {
      await page.evaluate((key) => {
        const adapter = window.makeReleaseAdapter(key);
        adapter.liveUpdate = { getStatus: async () => ({
          status: 'cancelled', recoveryRequired: false, reason: 'live-update-work-in-progress',
        }) };
        window.mountReleaseCenter(adapter);
      }, name);
      await expectText(page.locator('.release-update-stage [role="status"]'), '仍有正在执行、排队或收尾的任务');
      expect(await page.getByRole('button', { name: '刷新 DSH 页面' }).count()).toBe(0);
    } finally { await context.close(); }
  });

  it('keeps advanced controls collapsed and moves keyboard focus to the guide when a workspace gate blocks upgrading', async () => {
    const name = 'workspace-gate';
    const { context, page } = await createHarness(new Map([[name, { operationStatus: 'idle', channel: 'stable' }]]));
    try {
      await page.evaluate((key) => {
        const adapter = window.makeReleaseAdapter(key);
        adapter.liveUpdate = { getStatus: async () => ({
          status: 'cancelled', recoveryRequired: false, reason: 'live-update-workspace-not-ready',
        }) };
        window.mountReleaseCenter(adapter);
      }, name);
      await page.getByText('升级暂缓', { exact: true }).waitFor();
      expect(await page.getByLabel('更新渠道').isVisible()).toBe(false);
      const guide = page.getByText('更新受阻与回退指引', { exact: true });
      expect(await guide.isVisible()).toBe(false);
      await page.getByRole('button', { name: '查看处理办法' }).press('Enter');
      await guide.waitFor();
      expect(await guide.evaluate((element) => element === document.activeElement && element.parentElement.open)).toBe(true);
    } finally { await context.close(); }
  });

  it('explains queued and settling task handoffs and offers a safe status retry', async () => {
    for (const [reason, expected] of [
      ['live-update-queued-handoffs', '排队任务仍会继续'],
      ['live-update-settling-tasks', '还有任务正在处理，升级已停止'],
      ['live-update-work-or-host-not-ready', '暂时无法确认工作台或任务状态'],
    ]) {
      const name = `live-upgrade-${reason}`;
      const { context, page } = await createHarness(new Map([[name, { operationStatus: 'idle', channel: 'stable' }]]));
      let result = { status: 'cancelled', recoveryRequired: false, reason };
      let reads = 0;
      try {
        await page.exposeFunction('readLiveStatus', () => { reads++; return result; });
        await page.evaluate((key) => {
          const adapter = window.makeReleaseAdapter(key);
          adapter.liveUpdate = { getStatus: window.readLiveStatus };
          window.mountReleaseCenter(adapter);
        }, name);
        await expectText(page.locator('.release-update-stage [role="status"]'), expected);
        const retry = page.getByRole('button', { name: '刷新升级状态' });
        await retry.click();
        await expect.poll(() => reads).toBe(2);
        expect(await retry.count()).toBe(1);
        expect(await page.locator('.release-update-stage').textContent()).not.toMatch(/强行取消|启动原任务/);
      } finally { await context.close(); }
    }
  });

  it('lets the version gate recover an interrupted update without unlocking workbench actions', async () => {
    const name = 'recover-live-update';
    const host = { runningBuildTime: CLIENT_BUILD_TIME, operationStatus: 'idle', hostInstanceId: 'host-one', maintenance: { active: true } };
    const states = new Map([[name, host]]);
    const { context, page } = await createHarness(states);
    let result = { status: 'idle', recoveryRequired: true };
    let recovers = 0;
    let statusReads = 0;
    try {
      await page.clock.install();
      await page.exposeFunction('readLiveStatus', () => {
        if (++statusReads <= 3) throw new Error('synthetic coordinator disconnect during recovery');
        return result;
      });
      await page.exposeFunction('recoverLiveUpdate', () => {
        recovers++;
        result = { status: 'restored', recoveryRequired: false };
        return result;
      });
      await page.evaluate((key) => {
        const adapter = window.makeReleaseAdapter(key);
        adapter.liveUpdate = { getStatus: window.readLiveStatus, recoverUpdate: window.recoverLiveUpdate };
        window.mountBuildGate(adapter);
      }, name);
      const recover = page.getByRole('button', { name: '恢复工作台' });
      const retry = page.getByRole('button', { name: '刷新升级状态' });
      await expect.poll(() => retry.count()).toBe(1);
      await expectText(page.locator('.release-update-stage [role="status"]'), '暂时无法连接更新服务');
      expect(await recover.count()).toBe(0);
      for (const attempts of [2, 3]) {
        await page.clock.runFor(1000);
        await expect.poll(() => statusReads).toBe(attempts);
      }
      await page.clock.runFor(5000);
      expect(statusReads).toBe(3);
      await retry.click();
      await recover.waitFor();
      expect(statusReads).toBe(4);
      expect(recovers).toBe(0);
      await recover.click();
      await page.getByRole('button', { name: '刷新 DSH 页面' }).waitFor();
      expect(recovers).toBe(1);
      expect(await page.getByRole('button', { name: '工作台任务操作' }).count()).toBe(0);
    } finally { await context.close(); }
  });

  it('shows the accepted receipt without asking an already updated client to refresh again', async () => {
    const name = 'accepted-build-already-loaded';
    const { context, page } = await createHarness(new Map([[name, {
      operationStatus: 'idle', channel: 'stable', runningBuildTime: CLIENT_BUILD_TIME,
    }]]));
    try {
      let appliedBuildTime = '2026-11-21T00:00:00.000Z';
      await page.exposeFunction('readLiveStatus', () => ({ status: 'accepted', recoveryRequired: false, appliedBuildTime }));
      const mount = (key) => {
        const adapter = window.makeReleaseAdapter(key);
        adapter.liveUpdate = { getStatus: window.readLiveStatus };
        window.mountReleaseCenter(adapter);
      };
      await page.evaluate(mount, name);
      const refresh = page.getByRole('button', { name: '刷新 DSH 页面' });
      await refresh.waitFor();
      await page.evaluate(() => window.unmountReleaseCenter());
      appliedBuildTime = CLIENT_BUILD_TIME;
      await page.evaluate(mount, name);
      await expectText(page.locator('.release-update-stage [role="status"]'), '更新已应用');
      expect(await refresh.count()).toBe(0);
    } finally { await context.close(); }
  });

  it('opens workspace operations only for a matching Host that has finished unloading', async () => {
    const name = 'build-gate';
    const states = new Map([[name, { runningBuildTime: CLIENT_BUILD_TIME, operationStatus: 'closing', hostInstanceId: 'host-one' }]]);
    const { context, page, calls } = await createHarness(states);
    try {
      await page.evaluate((key) => window.mountBuildGate(window.makeReleaseAdapter(key)), name);
      const gate = page.getByRole('region', { name: '工作台版本检查' });
      const task = page.getByRole('button', { name: '工作台任务操作' });
      await expectText(gate.getByRole('status'), '暂时无法确认');
      expect(await task.count()).toBe(0);

      states.set(name, { runningBuildTime: '2026-11-18T00:00:00.000Z', operationStatus: 'idle' });
      await gate.getByRole('button', { name: '重新检查' }).click();
      await expectText(gate.getByRole('status'), '页面和插件版本不同');
      expect(await gate.getByRole('button', { name: '刷新页面' }).isVisible()).toBe(true);
      expect(await task.count()).toBe(0);

      states.set(name, { runningBuildTime: CLIENT_BUILD_TIME, operationStatus: 'idle', hostInstanceId: 'host-one' });
      await task.waitFor();
      expect(await gate.count()).toBe(0);
      expect(calls.get(name)).toBeGreaterThanOrEqual(3);
    } finally {
      await context.close();
    }
  });

  it('keeps the mounted draft and never retries a write after the Host changes', async () => {
    const name = 'reconnect';
    const states = new Map([[name, { runningBuildTime: CLIENT_BUILD_TIME, operationStatus: 'idle', hostInstanceId: 'host-one' }]]);
    const { context, page, actionCalls } = await createHarness(states);
    try {
      await page.evaluate((key) => window.mountBuildGate(window.makeReleaseAdapter(key)), name);
      const draft = page.getByRole('textbox', { name: '工作台草稿' });
      await draft.fill('持续编辑中的草稿');
      expect(await page.evaluate(() => window.tryWorkbenchAction())).toBe('host-one');

      states.set(name, { runningBuildTime: '2026-11-21T00:00:00.000Z', operationStatus: 'idle', hostInstanceId: 'host-two' });
      expect(await page.evaluate(() => window.tryWorkbenchAction())).toContain('工作台连接已切换');
      const gate = page.getByRole('region', { name: '工作台版本检查' });
      await expectText(gate.getByRole('status'), '页面和插件版本不同');
      expect(await draft.isVisible()).toBe(false);
      expect(await page.evaluate(() => window.tryWorkbenchAction())).toContain('正在核对工作台连接');
      expect(actionCalls.get(name)).toBe(2);

      states.set(name, { runningBuildTime: CLIENT_BUILD_TIME, operationStatus: 'idle', hostInstanceId: 'host-two' });
      await draft.waitFor();
      expect(await draft.inputValue()).toBe('持续编辑中的草稿');
      expect(actionCalls.get(name)).toBe(2);
      expect(await page.evaluate(() => window.tryWorkbenchAction())).toBe('host-two');

      states.set(name, { ...states.get(name), maintenance: { active: true } });
      expect(await page.evaluate(() => window.tryWorkbenchAction())).toContain('为更新做准备');
      await expectText(gate.getByRole('status'), '请等更新结束后再试');
      expect(await draft.isVisible()).toBe(false);
      states.set(name, { ...states.get(name), maintenance: { active: false } });
      await gate.getByRole('button', { name: '重新检查' }).click();
      await draft.waitFor();
      expect(await draft.inputValue()).toBe('持续编辑中的草稿');
      expect(actionCalls.get(name)).toBe(4);
    } finally {
      await context.close();
    }
  });

  it('opens the original task from a queue receipt after maintenance ends', async () => {
    const queued = { handoffId: 'synthetic-origin-task-7e7851f4', cardId: 'synthetic-card', queueState: 'queued_paused' };
    const { context, page } = await createHarness(new Map([['queue-receipt', {
      channel: 'stable', operationStatus: 'idle', maintenance: { active: false, queuedHandoffs: [queued] },
    }]]));
    try {
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('queue-receipt'), true,
        (task) => { window.openedOriginalTask = task; }));
      await page.getByText('排队和暂停的原任务', { exact: true }).click();
      await page.getByRole('button', { name: '打开原任务 · 7e7851f4' }).click();
      expect(await page.evaluate(() => window.openedOriginalTask)).toEqual(queued);
    } finally { await context.close(); }
  });

  it.each(['cancelled', 'accepted'])('opens the original task for review after an update is %s', async (status) => {
    const task = { handoffId: 'synthetic-interrupted-aa53bbcd', cardId: 'synthetic-card', queueState: 'claimed', executionStatus: 'interrupted' };
    const initial = { channel: 'stable', operationStatus: 'idle', maintenance: { active: false } };
    const states = new Map([['interrupted-receipt', initial]]);
    const { context, page } = await createHarness(states);
    try {
      await page.exposeFunction('readInterruptedUpdateStatus', () => {
        states.set('interrupted-receipt', { ...initial, maintenance: { ...initial.maintenance, queuedHandoffs: [task] } });
        return status === 'cancelled' ? { status, reason: 'live-update-workspace-not-ready' } : { status, needsTaskReview: 1 };
      });
      await page.evaluate(() => {
        const adapter = window.makeReleaseAdapter('interrupted-receipt');
        adapter.liveUpdate = { getStatus: window.readInterruptedUpdateStatus };
        window.mountReleaseCenter(adapter, true, (value) => { window.openedOriginalTask = value; });
      });
      await expectText(page.locator('.release-update-stage [role="status"]'), status === 'cancelled'
        ? '请打开下方中断的原任务核对执行结果' : '请打开下方原任务查看待核对事项');
      await page.getByText('执行中断，请核对原会话结果', { exact: true }).waitFor();
      await page.getByRole('button', { name: '打开原任务 · aa53bbcd' }).click();
      expect(await page.evaluate(() => window.openedOriginalTask)).toEqual(task);
    } finally { await context.close(); }
  });

  it('distinguishes the running Host, retained stage, and rejected package requirements', async () => {
    const receipt = { manifestSha256: 'a'.repeat(64), zipSha256: 'b'.repeat(64) };
    const staged = { version: '1.1.0', channel: 'stable', receivedAt: '2026-11-16T03:00:00.000Z', archiveDigest: `sha256:${receipt.zipSha256}`,
      sourceVerification: 'unsigned-source-claim-only', receipt };
    const state = { operationStatus: 'idle', channel: 'stable', currentVersion: '1.0.0', dshCompatibility: '0.2.1-rc.5', staged,
      message: 'update-manifest-invalid', lastRejection: { reason: 'dsh-compatibility-mismatch', packageVersion: '1.2.0', packageDshCompatibility: '0.3.0' } };
    const { context, page } = await createHarness(new Map([['package-evidence', state]]));
    try {
      let evidenceReads = 0;
      let finishLateRead;
      await page.exposeFunction('readFixtureReleaseEvidence', () => {
        evidenceReads++;
        if (evidenceReads === 2) throw new Error('fixture reread failed');
        if (evidenceReads === 7) return new Promise(resolve => { finishLateRead = resolve; });
        if (evidenceReads === 9) return { installed: { status: 'verification-failed' }, staged: null, lastSafeStart: null };
        if (evidenceReads === 10) return null;
        const lastSafeStart = evidenceReads >= 6
          ? evidenceReads === 6 ? { phase: 'rolled-back', rolledBackStageArchiveDigest: staged.archiveDigest } : { phase: 'accepted' }
          : { phase: 'awaiting-shutdown', recoveryBlock: {
            1: 'schema-changed', 3: 'database-check-failed', 4: 'boot-configuration-changed', 5: 'assets-unverified',
          }[evidenceReads] };
        return { installed: { status: 'verified-on-disk', build: { version: '1.0.0', commit: 'a'.repeat(40), assets: [] } },
          staged: { ...staged, status: 'matches-staging-receipt',
          receiptIdentity: [1, 6].includes(evidenceReads) ? receipt : { ...receipt, manifestSha256: 'c'.repeat(64) },
          tag: 'v1.1.0', dshCompatibility: state.dshCompatibility, zipSha256: receipt.zipSha256, zipBytes: 128, retainedArchive: false },
        lastSafeStart: { ...lastSafeStart, previousVersion: '1.0.0', nextVersion: '1.1.0' } };
      });
      await page.evaluate(() => {
        const adapter = window.makeReleaseAdapter('package-evidence');
        adapter.getReleasePackageEvidence = () => window.readFixtureReleaseEvidence();
        window.mountReleaseCenter(adapter);
      });
      await expectText(page.locator('.release-version'), '当前安装 1.0.0');
      await expectText(page.locator('.release-update'), '本机更新包 1.1.0（稳定版）');
      await expectText(page.locator('.release-update'), '版本 1.2.0 需要 DSH 0.3.0');
      const notice = page.getByRole('region', { name: '当前更新说明' });
      await notice.getByRole('button', { name: '查看完整更新说明' }).click();
      await notice.getByText('安装指引', { exact: true }).click();
      const openInstructions = notice.locator('details[open] li');
      expect(await openInstructions.allTextContents()).toEqual(currentReleaseNotes.installSteps);
      await notice.getByText('回退指引', { exact: true }).click();
      await expectText(openInstructions.filter({ hasText: '工作台会暂停自动恢复' }), '保留现有记录和备份');
      const diagnostics = page.getByRole('region', { name: '本机诊断信息' });
      await openReleaseOptions(page);
      await diagnostics.getByText('反馈与本机诊断', { exact: true }).click();
      await expectText(diagnostics, '反馈时可附上诊断文件和遇到问题前的操作。');
      expect(await diagnostics.getByLabel('脱敏诊断预览').isVisible()).toBe(false);
      await diagnostics.getByText('查看诊断内容', { exact: true }).click();
      expect(await diagnostics.getByLabel('脱敏诊断预览').isVisible()).toBe(true);
      expect(evidenceReads).toBe(0);
      await openReleaseOptions(page);
      await page.getByText('更新包与构建', { exact: true }).click();
      await page.getByRole('button', { name: '核对构建清单' }).click();
      const packageEvidence = page.getByLabel('更新包与文件检查');
      await expectText(packageEvidence.getByRole('status'), '工作库结构已变化，自动回退已停止');
      await expectText(packageEvidence.getByRole('status'), '本机构建文件、清单摘要和运行中 Host 的构建时间一致');
      await expectText(packageEvidence.getByRole('status'), '本机文件与暂存回执一致');
      expect(await packageEvidence.locator('details').filter({ hasText: '当前 Host 的构建清单' }).getAttribute('open')).toBeNull();
      const stageDetails = packageEvidence.locator('details').filter({ hasText: '暂存包的校验清单' });
      expect(await stageDetails.getAttribute('open')).toBeNull();
      expect(await stageDetails.getByText('暂存清单及文件', { exact: true }).isVisible()).toBe(false);
      await stageDetails.locator('summary').press('Enter');
      await expectText(stageDetails, '暂存清单及文件');
      expect(evidenceReads).toBe(1);
      await page.getByRole('button', { name: '重新核对文件' }).click();
      await expectText(packageEvidence.getByRole('alert'), '无法读取构建清单');
      expect(await packageEvidence.textContent()).not.toContain('暂存清单及文件');
      await openReleaseOptions(page);
      await page.getByRole('button', { name: '核对构建清单' }).click();
      await expectText(packageEvidence, '暂存记录有变化，请重新核对');
      await expectText(packageEvidence.getByRole('status'), '工作库未通过启动检查，自动回退已停止');
      expect(await packageEvidence.textContent()).not.toContain('暂存清单及文件');
      await page.getByRole('button', { name: '重新核对文件' }).click();
      await expectText(packageEvidence.getByRole('status'), '启动配置已变化，自动回退已停止');
      await page.getByRole('button', { name: '重新核对文件' }).click();
      await expectText(packageEvidence.getByRole('status'), '当前或备份中的插件文件未通过校验');
      await page.getByRole('button', { name: '重新核对文件' }).click();
      await expectText(packageEvidence.getByRole('status'), '上次安全启动已恢复旧插件文件');
      const outcome = packageEvidence.getByRole('status');
      await expectText(outcome, '尝试安装 1.1.0，已恢复 1.0.0');
      await expectText(outcome, '再次安全启动会跳过同一份包');
      expect(await outcome.evaluate(node => Boolean(
        node.compareDocumentPosition(node.parentElement.querySelector('details')) & Node.DOCUMENT_POSITION_FOLLOWING,
      ))).toBe(true);

      await page.clock.install();
      const check = packageEvidence.getByRole('button');
      await check.press('Enter');
      await expectText(outcome, '正在读取构建清单');
      expect(await check.getAttribute('aria-disabled')).toBe('true');
      await check.press('Enter');
      expect(evidenceReads).toBe(7);
      await page.clock.runFor(15_000);
      await expectText(packageEvidence.getByRole('alert'), '读取构建清单超过 15 秒');
      expect(await check.evaluate(node => node === document.activeElement)).toBe(true);
      expect(await packageEvidence.locator('details').count()).toBe(0);
      await check.press('Enter');
      await expectText(outcome, '已从 1.0.0 更新至 1.1.0');
      expect(evidenceReads).toBe(8);
      finishLateRead({ lastSafeStart: { phase: 'rolled-back', previousVersion: '1.0.0', nextVersion: '1.1.0' } });
      await page.clock.runFor(100);
      await expectText(outcome, '已从 1.0.0 更新至 1.1.0');
      await check.press('Enter');
      await expectText(outcome, '构建文件未通过本机复查');
      await expectText(outcome, '尚未读到当前暂存包的校验结果');
      expect(await packageEvidence.locator('details').count()).toBe(0);
      await check.press('Enter');
      await expectText(packageEvidence.getByRole('alert'), '无法读取构建清单');
    } finally { await context.close(); }
  });

  it('reassesses a retained stage when the running Host changes version or DSH requirements', async () => {
    const staged = { version: '1.1.0', channel: 'stable', status: 'pending-safe-install',
      archiveDigest: `sha256:${'a'.repeat(64)}`, sourceVerification: 'github-release-metadata-and-asset-digest',
      receipt: { dshCompatibility: '0.2.1-rc.5', reviewedRecovery: true } };
    const initial = { operationStatus: 'idle', channel: 'stable', currentVersion: '1.0.0',
      dshCompatibility: '0.2.1-rc.5', stagedVersionRelation: 'newer', staged };
    const states = new Map([['retained-stage', initial]]);
    const { context, page } = await createHarness(states);
    try {
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('retained-stage')));
      const stage = page.locator('.release-update-stage');
      await openReleaseOptions(page);
      const refresh = page.locator('.release-update-readback').getByRole('button', { name: '刷新本机状态', exact: true });
      const downloadActions = page.locator('.release-update-download-actions');
      const header = page.locator('.release-center-heading');
      expect(await header.getByRole('button', { name: '检查并下载更新' }).count()).toBe(1);
      expect(await downloadActions.getByRole('button', { name: '检查并下载更新' }).count()).toBe(0);
      const releaseNotes = page.getByRole('region', { name: '当前更新说明' });
      expect(await releaseNotes.getByRole('heading', { name: '已知限制' }).count()).toBe(0);
      await releaseNotes.getByRole('button', { name: '查看完整更新说明' }).press('Enter');
      expect(await releaseNotes.getByText(/已知限制（\d+ 项）/).count()).toBe(1);
      expect(await releaseNotes.getByRole('heading', { name: '已知限制' }).count()).toBe(0);
      await releaseNotes.locator('.release-note-details details').nth(1).locator('summary').click();
      expect(await releaseNotes.getByRole('heading', { name: '已知限制' }).count()).toBe(1);
      await releaseNotes.getByRole('button', { name: '标记已读并收起' }).press('Enter');
      expect(await releaseNotes.getByRole('heading', { name: '已知限制' }).count()).toBe(0);
      expect(await downloadActions.getByRole('button', { name: '刷新本机状态' }).count()).toBe(0);
      expect(await downloadActions.getByLabel('导入离线 ZIP').count()).toBe(1);
    const eligible = '可通过安全启动检查能否安装。';
      await expectText(stage, eligible);
      await expectText(page.locator('.release-update-stage-summary'), '已下载 1.1.0');
      states.set('retained-stage', { ...initial, lastCheckOutcome: 'failed', message: 'update-release-source-unavailable', dshCompatibility: '0.3.0' });
      await refresh.click();
      await expectText(stage, '当前更新器要求 DSH 0.3.0。此包与当前 DSH 要求不匹配。');
      await expectText(page.locator('.release-update-stage-summary'), '本机更新包 1.1.0');
      await expectText(page.locator('.release-update'), '暂时无法连接更新服务');
      expect(await stage.textContent()).not.toContain(eligible);
      states.set('retained-stage', { ...initial, lastCheckOutcome: 'checked', message: 'update-no-stable-release', currentVersion: '1.2.0', stagedVersionRelation: 'older' });
      await refresh.click();
      await expectText(page.locator('.release-update-stage-summary'), '本机保留的更新包 1.1.0');
      await expectText(stage, '这是旧版更新包，已留在本机。');
      await expectText(page.locator('.release-update'), '暂时没有可用的稳定版');
      expect(await stage.textContent()).not.toContain(eligible);
      states.set('retained-stage', { ...initial, currentVersion: '1.1.0', stagedVersionRelation: 'same' });
      await refresh.click();
      await expectText(page.locator('.release-update-stage-summary'), '本机保留的更新包 1.1.0');
      await expectText(stage, '与当前版本相同，无需安装。');
      expect(await stage.textContent()).toContain('在线获取时已比对固定 GitHub Release 与附件 SHA-256');
      states.set('retained-stage', { ...initial, stagedVersionRelation: undefined });
      await refresh.click();
      await expectText(stage, '暂时无法确认能否安装。');
      expect(await stage.textContent()).not.toContain(eligible);
    } finally { await context.close(); }
  });

  it('previews a bounded diagnostic before copy and selects its text if copy fails', async () => {
    const runningBuildTime = '2026-11-19T23:55:00.000Z';
    const privateFixture = 'synthetic-private-diagnostic-value';
    const states = new Map([
      ['with-host', { currentVersion: '0.1.0', runningBuildTime, operationStatus: 'idle', path: privateFixture,
        lastCheckAt: '2026-11-19T23:58:00.000Z', lastCheckAtBasis: 'attempt-start', lastCheckOutcome: 'failed', message: privateFixture }],
      ['legacy-host', { currentVersion: '0.1.0', runningBuildTime: privateFixture, operationStatus: 'idle' }],
      ['unavailable', { currentVersion: privateFixture, operationStatus: 'idle' }],
    ]);
    const { context, page, calls } = await createHarness(states);
    try {
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'userAgentData', { value: { platform: 'Windows' }, configurable: true });
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied'); } }, configurable: true });
        window.mountReleaseCenter(window.makeReleaseAdapter('with-host'));
      });
      await expectText(page.getByLabel('插件更新'), runningBuildTime);
      const notesAction = page.getByRole('button', { name: '查看完整更新说明' });
      expect(await notesAction.evaluate(el => Boolean(el.closest('.release-notice').compareDocumentPosition(document.querySelector('.release-update')) & Node.DOCUMENT_POSITION_PRECEDING))).toBe(true);
      expect(await notesAction.getAttribute('aria-expanded')).toBe('false');
      const diagnostic = page.getByLabel('本机诊断信息');
      const preview = diagnostic.getByLabel('脱敏诊断预览');
      expect(await diagnostic.getByRole('button', { name: '复制诊断' }).isVisible()).toBe(false);
      expect(await preview.isVisible()).toBe(false);
      await openReleaseOptions(page);
      await diagnostic.getByText('反馈与本机诊断', { exact: true }).click();
      expect(await preview.isVisible()).toBe(false);
      await diagnostic.getByText('查看诊断内容', { exact: true }).click();
      expect(await preview.isVisible()).toBe(true);
      await diagnostic.getByRole('button', { name: '复制诊断' }).click();
      await expect.poll(() => preview.evaluate(el => el === document.activeElement && el.selectionEnd === el.value.length)).toBe(true);
      await expectText(diagnostic.getByRole('status'), '复制失败。已选中预览');
      const text = await preview.inputValue();
      const report = JSON.parse(text);
      expect(report).toMatchObject({
        schemaVersion: 1,
        app: { version: clientPackage.version, buildTime: CLIENT_BUILD_TIME },
        host: { version: '0.1.0', buildTime: runningBuildTime },
        clientPlatform: 'Windows',
        releaseCheck: { outcome: 'failed', at: '2026-11-19T23:58:00.000Z', basis: 'attempt-start', entry: '工作台设置 → 版本与更新 → 插件更新' },
      });
      expect(text).not.toContain(privateFixture);
      const downloadEvent = page.waitForEvent('download');
      await diagnostic.getByRole('button', { name: '下载 JSON' }).click();
      const download = await downloadEvent;
      expect(download.suggestedFilename()).toBe('ai-workbench-diagnostic.json');
      expect(await fs.readFile(await download.path(), 'utf8')).toBe(text);
      await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (value) => { window.copiedDiagnostic = value; } }, configurable: true,
      }));
      await diagnostic.getByRole('button', { name: '复制诊断' }).press('Enter');
      await expectText(diagnostic.getByRole('status'), '已复制到本机剪贴板。');
      expect(await page.evaluate(() => window.copiedDiagnostic)).toBe(text);
      await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: () => new Promise((_, reject) => { window.rejectClip = () => reject(new Error('denied')); }) },
        configurable: true,
      }));
      const copy = diagnostic.getByRole('button', { name: '复制诊断' });
      await copy.press('Enter');
      await notesAction.focus();
      await page.evaluate(() => window.rejectClip());
      await expectText(diagnostic.getByRole('status'), '复制失败。');
      expect(await notesAction.evaluate(el => el === document.activeElement)).toBe(true);
      expect(await diagnostic.getByRole('status').textContent()).toContain('可从预览手动复制或下载 JSON。');

      await copy.press('Enter');
      const nextDownload = page.waitForEvent('download');
      const save = diagnostic.getByRole('button', { name: '下载 JSON' });
      await save.press('Enter');
      await nextDownload;
      await page.evaluate(() => window.rejectClip());
      await expectText(diagnostic.getByRole('status'), '已请求下载本机诊断文件。');
      expect(await save.evaluate(el => el === document.activeElement)).toBe(true);
      expect(calls.get('with-host')).toBe(1);

      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('legacy-host')));
      await expect.poll(async () => JSON.parse(await preview.inputValue()).host).toEqual({ version: '0.1.0', buildTime: null });
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('unavailable')));
      await expect.poll(async () => JSON.parse(await preview.inputValue()).host).toBeNull();
      expect(await preview.inputValue()).not.toContain(privateFixture);
    } finally { await context.close(); }
  });

  it('explains an offline package asset mismatch while showing the retained stage', async () => {
    const state = { operationStatus: 'idle', channel: 'stable', currentVersion: '1.0.0',
      staged: { version: '1.1.0', channel: 'stable', sourceVerification: 'unsigned-source-claim-only' } };
    const states = new Map([['asset-mismatch', state]]);
    const { context, page } = await createHarness(states);
    try {
      await page.evaluate(() => {
        const adapter = window.makeReleaseAdapter('asset-mismatch');
        window.importCalls = 0;
        adapter.importOfflineUpdatePackage = () => {
          window.importCalls++;
          return new Promise((resolve, reject) => { window.finishImport = { resolve, reject }; });
        };
        window.mountReleaseCenter(adapter);
      });
      const update = page.getByLabel('插件更新');
      await openReleaseOptions(page);
      const importActions = update.locator('.release-update-download-actions');
      await expectText(update, '本机更新包 1.1.0（稳定版）');
      const file = importActions.locator('input[type="file"]');
      await file.setInputFiles({ name: 'damaged.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') });
      await expectText(importActions.getByRole('status'), '离线包必须是 ZIP 文件');
      expect(await page.evaluate(() => window.importCalls)).toBe(0);
      await file.focus();
      await file.setInputFiles({
        name: 'damaged.zip', mimeType: 'application/zip', buffer: Buffer.from('fixture'),
      });
      await page.getByRole('progressbar', { name: '正在导入并校验离线更新包。' }).waitFor();
      await expect.poll(() => page.evaluate(() => window.importCalls)).toBe(1);
      expect(await file.isDisabled()).toBe(true);
      expect(await file.evaluate(el => el === document.activeElement)).toBe(true);
      const duplicatePrevented = await file.evaluate(el => !el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      expect(duplicatePrevented).toBe(true);
      await page.evaluate(() => window.finishImport.reject(new Error('update-asset-integrity-failed:index.mjs')));
      await expectText(importActions.getByRole('status'), '更新文件校验失败。请重新下载。');
      expect(await update.textContent()).toContain('本机更新包 1.1.0（稳定版）');
      expect(await update.textContent()).not.toContain('update-asset-integrity-failed');
      await expect.poll(() => file.isEnabled()).toBe(true);
      await file.setInputFiles({ name: 'repaired.zip', mimeType: 'application/zip', buffer: Buffer.from('fixture') });
      await expect.poll(() => page.evaluate(() => window.importCalls)).toBe(2);
      await page.evaluate((next) => window.finishImport.resolve({ ...next, message: '离线包校验通过，已暂存。' }), state);
      await expectText(importActions.getByRole('status'), '离线包校验通过，已暂存。');
      expect(await file.evaluate(el => el === document.activeElement)).toBe(true);
    } finally { await context.close(); }
  });

  it('offers a separate source check for the imported file and retains it after a mismatch', async () => {
    const digest = 'a'.repeat(64);
    const imported = { operationStatus: 'idle', channel: 'stable', currentVersion: '0.1.0', dshCompatibility: '0.2.2-rc.5',
      importedPackageVerificationAvailable: true, stagedVersionRelation: 'newer',
      staged: { version: '0.1.1', channel: 'stable', status: 'pending-safe-install-source-unverified',
        sourceVerification: 'unsigned-source-claim-only', receipt: { dshCompatibility: '0.2.2-rc.5', zipSha256: digest, reviewedRecovery: true } } };
    const name = 'verify-imported-source';
    const { context, page, actionCalls } = await createHarness(new Map([[name, imported]]));
    try {
      await page.evaluate(name => {
        const adapter = window.makeReleaseAdapter(name);
        adapter.refreshUpdateMetadata = () => window.bridgeGetUpdateState(name);
        window.verifyCalls = [];
        adapter.verifyImportedUpdatePackage = input => {
          window.verifyCalls.push(input);
          return new Promise((resolve, reject) => { window.finishSourceCheck = { resolve, reject }; });
        };
        window.mountReleaseCenter(adapter);
      }, name);
      const verify = page.getByRole('button', { name: '核对更新包来源', exact: true });
      const section = page.getByRole('region', { name: '版本与更新', exact: true });
      await verify.press('Enter');
      await expectText(section, '正在核对更新包来源…');
      expect(await verify.isDisabled()).toBe(true);
      expect(await page.evaluate(() => window.verifyCalls)).toEqual([{ expectedArchiveDigest: 'sha256:' + digest }]);
      await page.evaluate(() => window.finishSourceCheck.reject(new Error('update-offline-source-mismatch')));
      await expectText(section, '本机更新包与发行页的文件不一致');
      await expect.poll(() => verify.isEnabled()).toBe(true);
      await verify.press('Enter');
      await expect.poll(() => page.evaluate(() => window.verifyCalls.length)).toBe(2);
      await page.evaluate(state => window.finishSourceCheck.resolve({ ...state, staged: {
        ...state.staged, status: 'pending-safe-install', sourceVerification: 'github-release-metadata-and-asset-digest',
        archiveDigest: 'sha256:' + state.staged.receipt.zipSha256,
      }, message: '已核对更新包来源。' }), imported);
      await verify.waitFor({ state: 'hidden' });
      await expectText(section, '已核对更新包来源。');
      await page.getByRole('button', { name: '检查更新', exact: true }).and(page.locator(':focus')).waitFor({ timeout: 4000 });
      expect(actionCalls.get(name) ?? 0).toBe(0);
    } finally { await context.close(); }
  });

  it('keeps actions disabled while working and restores them after an idle snapshot', async () => {
    const states = new Map([
      ['work', { operationStatus: 'checking', lastCheckAt: '2026-11-16T03:04:05.000Z', lastCheckAtBasis: 'attempt-start', channel: 'stable', currentVersion: '1.0.0' }],
      ['closing', { operationStatus: 'closing', channel: 'stable' }],
      ['closed', { operationStatus: 'closed', channel: 'stable' }],
    ]);
    const { context, page } = await createHarness(states);
    try {
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('work')));
      const check = page.getByRole('button', { name: '检查并下载更新' });
      await openReleaseOptions(page);
      const channel = page.getByLabel('更新渠道');
      const offlineImport = page.locator('input[type="file"]');
      await expectText(page.locator('.release-update'), '正在检查更新…');
      expect(await check.isDisabled()).toBe(true);
      expect(await channel.isDisabled()).toBe(true);
      expect(await offlineImport.isDisabled()).toBe(true);
      await expectText(page.locator('.release-update'), '本次检查开始于');

      states.set('work', { operationStatus: 'idle', lastCheckAt: '2026-11-16T03:04:05.000Z', lastCheckAtBasis: 'attempt-start', channel: 'stable', currentVersion: '1.0.0' });
      await expect.poll(() => check.isDisabled(), { timeout: 4000 }).toBe(false);
      expect(await channel.isDisabled()).toBe(false);
      expect(await offlineImport.isDisabled()).toBe(false);
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);

      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('closing')));
      await expectText(page.locator('.release-update'), '更新服务正在关闭');
      expect(await check.isDisabled()).toBe(true);
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('closed')));
      await expectText(page.locator('.release-update'), '更新服务已关闭');
      expect(await check.isDisabled()).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('ignores a late read after adapter replacement and after unmount', async () => {
    const states = new Map([
      ['old', { operationStatus: 'checking', channel: 'stable' }],
      ['new', { operationStatus: 'idle', channel: 'test', currentVersion: '2.0.0' }],
      ['unmount', { operationStatus: 'checking', channel: 'stable' }],
    ]);
    const held = new Map();
    const { context, page, calls } = await createHarness(states, held);
    try {
      let resolveOld;
      held.set('old', { promise: new Promise((resolve) => { resolveOld = resolve; }) });
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('old')));
      await expect.poll(() => calls.get('old')).toBe(1);
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('new')));
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      resolveOld({ operationStatus: 'checking', channel: 'stable', message: 'late-old-state' });
      await page.waitForTimeout(50);
      expect(await page.locator('.release-update').textContent()).not.toContain('late-old-state');
      await expectText(page.locator('.release-version'), '当前安装 2.0.0');

      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('unmount')));
      await expectText(page.locator('.release-update'), '正在检查更新…');
      let resolvePoll;
      held.set('unmount', { promise: new Promise((resolve) => { resolvePoll = resolve; }) });
      await expect.poll(() => calls.get('unmount')).toBe(2);
      await page.evaluate(() => window.unmountReleaseCenter());
      resolvePoll({ operationStatus: 'checking', channel: 'stable' });
      await page.waitForTimeout(800);
      expect(calls.get('unmount')).toBe(2);
      expect(await page.locator('#root').textContent()).toBe('');
    } finally {
      await context.close();
    }
  });

  it('supports legacy state without operationStatus and does not poll it', async () => {
    const states = new Map([['legacy', { channel: 'stable', currentVersion: '0.9.0', lastCheckAt: '2026-11-15T03:04:05.000Z' }]]);
    const { context, page, calls } = await createHarness(states);
    try {
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('legacy')));
      await expectText(page.locator('.release-update'), '最近检查记录');
      expect(await page.locator('.release-update').textContent()).not.toContain('上次开始检查');
      expect(await page.getByRole('button', { name: '检查并下载更新' }).isDisabled()).toBe(false);
      await page.waitForTimeout(850);
      expect(calls.get('legacy')).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('keeps the last working state at the poll cap or read failure and recovers through read-only refresh', async () => {
    const states = new Map([
      ['capped', { operationStatus: 'checking', channel: 'stable' }],
      ['failed', { operationStatus: 'checking', channel: 'stable' }],
    ]);
    const failures = new Set();
    const held = new Map();
    const actionHeld = new Map();
    const { context, page, calls, actionCalls } = await createHarness(states, held, failures, actionHeld);
    try {
      await page.clock.install();
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('capped')));
      const check = page.getByRole('button', { name: '检查并下载更新' });
      await openReleaseOptions(page);
      const refresh = page.getByRole('button', { name: '刷新本机状态' });
      await expectText(page.locator('.release-update'), '正在检查更新…');
      for (let index = 0; index < UPDATE_POLL_LIMIT + 1; index += 1) {
        await page.clock.runFor(UPDATE_POLL_INTERVAL);
      }
      await expectText(page.locator('.release-update'), '页面已暂停自动刷新。');
      expect(await page.locator('.release-update').textContent()).toContain('正在检查更新…');
      expect(await check.isDisabled()).toBe(true);
      expect(await refresh.isDisabled()).toBe(false);
      expect(calls.get('capped')).toBe(UPDATE_POLL_LIMIT + 1);

      states.set('capped', { operationStatus: 'idle', channel: 'stable' });
      await refresh.click();
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      expect(await check.isDisabled()).toBe(false);
      expect(actionCalls.get('capped') ?? 0).toBe(0);

      let resolveCheckAction;
      actionHeld.set('capped', { promise: new Promise((resolve) => { resolveCheckAction = resolve; }) });
      await check.click();
      await expect.poll(() => check.isDisabled()).toBe(true);
      expect(await refresh.isDisabled()).toBe(false);
      const actionsBeforeRefresh = actionCalls.get('capped');
      await refresh.click();
      await expectText(page.locator('.release-update'), '正在检查更新…');
      expect(actionCalls.get('capped')).toBe(actionsBeforeRefresh);
      expect(await check.isDisabled()).toBe(true);
      resolveCheckAction({ operationStatus: 'idle', channel: 'stable' });
      await expect.poll(() => check.isDisabled()).toBe(false);
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);

      states.set('capped', { operationStatus: 'checking', channel: 'stable' });
      await refresh.click();
      await expectText(page.locator('.release-update'), '正在检查更新…');
      let resolveHiddenPoll;
      held.set('capped', { promise: new Promise((resolve) => { resolveHiddenPoll = resolve; }) });
      await page.clock.runFor(UPDATE_POLL_INTERVAL);
      await expect.poll(() => calls.get('capped')).toBe(45);
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('capped'), false));
      resolveHiddenPoll({ operationStatus: 'checking', message: 'late-state-while-hidden' });
      await page.clock.runFor(5000);
      expect(calls.get('capped')).toBe(45);
      expect(await page.locator('.release-update').textContent()).not.toContain('late-state-while-hidden');
      states.set('capped', { operationStatus: 'idle', channel: 'stable' });
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('capped'), true));
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      expect(calls.get('capped')).toBe(46);
      expect(await check.isDisabled()).toBe(false);

      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('failed')));
      await expectText(page.locator('.release-update'), '正在检查更新…');
      failures.add('failed');
      await page.clock.runFor(UPDATE_POLL_INTERVAL + 1);
      await expectText(page.locator('.release-update'), '暂时无法获取更新状态。 页面仍显示上次状态。请手动刷新。');
      expect(await page.locator('.release-update').textContent()).toContain('正在检查更新…');
      expect(await check.isDisabled()).toBe(true);
      expect(await refresh.isDisabled()).toBe(false);
      expect(calls.get('failed')).toBe(2);
      await page.clock.runFor(5000);
      expect(calls.get('failed')).toBe(2);

      states.set('failed', { operationStatus: 'idle', channel: 'stable' });
      await refresh.click();
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      expect(await check.isDisabled()).toBe(false);
      expect(actionCalls.get('failed') ?? 0).toBe(0);

      states.set('failed', { operationStatus: 'closed', message: 'update-operation-cancelled' });
      await refresh.click();
      await expectText(page.locator('.release-update'), '本次更新操作已取消；未进入安装。');
      states.set('failed', { operationStatus: 'closed', message: 'update-updater-closed' });
      await refresh.click();
      await expectText(page.locator('.release-update'), '更新服务已关闭。请重新打开工作台后再试。');
    } finally {
      await context.close();
    }
  }, 30000);

  it('lets a newer manual refresh win over an older pending poll in the same turn', async () => {
    const states = new Map([['race', { operationStatus: 'checking', channel: 'stable' }]]);
    const held = new Map();
    const actionHeld = new Map();
    const { context, page, calls, actionCalls } = await createHarness(states, held, new Set(), actionHeld);
    try {
      await page.clock.install();
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('race')));
      const check = page.getByRole('button', { name: '检查并下载更新' });
      await openReleaseOptions(page);
      const refresh = page.getByRole('button', { name: '刷新本机状态' });
      await expectText(page.locator('.release-update'), '正在检查更新…');
      let resolvePoll;
      let resolveManual;
      held.set('race', [
        { promise: new Promise((resolve) => { resolvePoll = resolve; }) },
        { promise: new Promise((resolve) => { resolveManual = resolve; }) },
      ]);
      await page.clock.runFor(UPDATE_POLL_INTERVAL);
      await expect.poll(() => calls.get('race')).toBe(2);
      await refresh.press('Enter');
      await expect.poll(() => calls.get('race')).toBe(3);
      await expectText(page.locator('.release-update'), '正在刷新更新状态');
      expect(await refresh.isDisabled()).toBe(true);
      expect(await refresh.evaluate(el => el === document.activeElement)).toBe(true);
      await page.keyboard.press('Space');

      resolveManual({ operationStatus: 'idle', channel: 'stable' });
      resolvePoll({ operationStatus: 'checking', channel: 'stable', message: 'stale-poll-result' });
      await page.evaluate(() => Promise.resolve());
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      await expectText(page.locator('.release-update-readback'), '本机更新状态已刷新。');
      expect(await refresh.evaluate(el => el === document.activeElement)).toBe(true);
      expect(calls.get('race')).toBe(3);
      expect(await check.isDisabled()).toBe(false);
      expect(await page.locator('.release-update').textContent()).not.toContain('stale-poll-result');

      let resolveAction;
      actionHeld.set('race', { promise: new Promise((resolve) => { resolveAction = resolve; }) });
      await check.click();
      await expect.poll(() => check.isDisabled()).toBe(true);
      let resolveReadDuringAction;
      held.set('race', { promise: new Promise((resolve) => { resolveReadDuringAction = resolve; }) });
      await refresh.click();
      await expect.poll(() => calls.get('race')).toBe(4);
      resolveAction({ operationStatus: 'idle', channel: 'stable' });
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      resolveReadDuringAction({ operationStatus: 'checking', channel: 'stable', message: 'stale-read-after-action' });
      await page.evaluate(() => Promise.resolve());
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      expect(await check.isDisabled()).toBe(false);
      expect(actionCalls.get('race')).toBe(1);
      expect(await page.locator('.release-update').textContent()).not.toContain('stale-read-after-action');
      expect(await page.locator('.release-update').textContent()).not.toContain('正在刷新更新状态');
    } finally {
      await context.close();
    }
  }, 30000);

  it('times out version reads, retains staged information and recovers without performing a package operation', async () => {
    const name = 'version-read-timeouts';
    const staged = { version: '0.1.2', channel: 'stable' };
    const idle = { operationStatus: 'idle', channel: 'stable', currentVersion: '0.1.1', staged,
      lastCheckOutcome: 'checked', updateAvailable: true, latest: { channel: 'stable', status: 'available', version: '0.1.3' } };
    const states = new Map([[name, idle]]);
    const held = new Map();
    let finishInitial;
    held.set(name, { promise: new Promise(resolve => { finishInitial = resolve; }) });
    const { context, page, calls, actionCalls } = await createHarness(states, held);
    let finishMetadata;
    let checks = 0;
    try {
      await page.clock.install();
      await page.exposeFunction('refreshVersion', () => {
        checks++;
        if (checks === 1) return new Promise(resolve => { finishMetadata = resolve; });
        return { ...idle, updateAvailable: false, latest: { channel: 'stable', status: 'up-to-date', version: '0.1.1' } };
      });
      await page.evaluate((key) => {
        const adapter = window.makeReleaseAdapter(key);
        adapter.refreshUpdateMetadata = window.refreshVersion;
        window.mountReleaseCenter(adapter);
      }, name);
      const localStatus = page.locator('.release-update-readback');
      await openReleaseOptions(page);
      const refresh = page.getByRole('button', { name: '刷新本机状态', exact: true });
      await expect.poll(() => calls.get(name)).toBe(1);
      await page.clock.fastForward(15_100);
      await expectText(localStatus, '获取更新状态超时');
      await refresh.press('Enter');
      await expectText(page.locator('.release-update'), '本机更新包 0.1.2');
      finishInitial({ operationStatus: 'closed', message: 'late-initial-read' });

      let finishManual;
      held.set(name, { promise: new Promise(resolve => { finishManual = resolve; }) });
      await refresh.press('Enter');
      await expect.poll(() => calls.get(name)).toBe(3);
      await page.clock.fastForward(15_100);
      await expectText(localStatus, '获取更新状态超时');
      expect(await refresh.isDisabled()).toBe(false);
      expect(await page.locator('.release-update-stage-summary').textContent()).toContain('0.1.2');
      await refresh.press('Enter');
      await expectText(localStatus, '本机更新状态已刷新');
      finishManual({ operationStatus: 'closed', message: 'late-manual-read' });
      const check = page.getByRole('button', { name: '检查更新', exact: true });
      const priorDownload = page.getByRole('button', { name: '下载更新', exact: true });
      await priorDownload.waitFor();
      await check.press('Enter');
      await expect.poll(() => checks).toBe(1);
      await page.clock.fastForward(15_100);
      const metadata = page.locator('.release-metadata-feedback');
      await expectText(metadata, '检查更新超时');
      const download = page.getByRole('button', { name: '下载更新', exact: true });
      expect(await download.count()).toBe(0);
      await expectText(page.locator('.release-update'), '上次查到的版本 0.1.3（稳定版）');
      await refresh.press('Enter');
      await expectText(localStatus, '本机更新状态已刷新');
      expect(await download.count()).toBe(0);
      expect(await check.isDisabled()).toBe(false);
      await check.press('Enter');
      await expectText(metadata, '当前版本暂无可用更新');
      finishMetadata({ ...idle, message: 'late-version-read' });
      await expectText(metadata, '当前版本暂无可用更新');
      expect(await page.locator('.release-center').textContent()).not.toMatch(/late-(initial|manual|version)-read/);

      states.set(name, { ...idle, operationStatus: 'checking' });
      await refresh.press('Enter');
      await expectText(page.locator('.release-update'), '正在检查更新');
      const beforePoll = calls.get(name);
      let finishPoll;
      held.set(name, { promise: new Promise(resolve => { finishPoll = resolve; }) });
      await page.clock.runFor(UPDATE_POLL_INTERVAL + 1);
      await expect.poll(() => calls.get(name)).toBe(beforePoll + 1);
      await page.clock.fastForward(15_100);
      await expectText(localStatus, '获取更新状态超时');
      expect(await check.isDisabled()).toBe(true);
      expect(await refresh.isDisabled()).toBe(false);
      states.set(name, idle);
      await refresh.press('Enter');
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      finishPoll({ operationStatus: 'closed', message: 'late-poll-read' });
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      expect(await page.locator('.release-center').textContent()).not.toContain('late-poll-read');
      expect(actionCalls.get(name) ?? 0).toBe(0);
    } finally {
      await context.close();
    }
  }, 12_000);

  it('clears initial loading when manual idle state wins over a late initial read', async () => {
    const states = new Map([['initial', { operationStatus: 'idle', channel: 'stable' }]]);
    const held = new Map();
    const failures = new Set();
    let resolveInitial;
    held.set('initial', { promise: new Promise((resolve) => { resolveInitial = resolve; }) });
    const { context, page, calls } = await createHarness(states, held, failures);
    try {
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('initial')));
      const check = page.getByRole('button', { name: '检查并下载更新' });
      await openReleaseOptions(page);
      const refresh = page.getByRole('button', { name: '刷新本机状态' });
      await expect.poll(() => calls.get('initial')).toBe(1);
      expect(await check.isDisabled()).toBe(true);

      await refresh.click();
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      await expect.poll(() => calls.get('initial')).toBe(2);
      expect(await check.isDisabled()).toBe(false);

      resolveInitial({ operationStatus: 'checking', channel: 'stable', message: 'late-initial-state' });
      await page.evaluate(() => Promise.resolve());
      await expect.poll(() => page.getByRole('progressbar').count()).toBe(0);
      expect(await check.isDisabled()).toBe(false);
      expect(await page.locator('.release-update').textContent()).not.toContain('late-initial-state');

      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('initial'), false));
      let resolveInitialAfterFailure;
      held.set('initial', { promise: new Promise((resolve) => { resolveInitialAfterFailure = resolve; }) });
      failures.add('initial');
      await page.evaluate(() => window.mountReleaseCenter(window.makeReleaseAdapter('initial'), true));
      await expect.poll(() => calls.get('initial')).toBe(3);
      await refresh.click();
      await expectText(page.locator('.release-update'), '暂时无法获取更新状态。 页面仍显示上次状态。 请稍后再试。');
      expect(await check.isDisabled()).toBe(false);
      expect(await page.locator('.release-update').textContent()).not.toContain('正在获取更新状态…');
      resolveInitialAfterFailure({ operationStatus: 'checking', message: 'late-initial-after-read-error' });
      await page.evaluate(() => Promise.resolve());
      expect(await page.getByRole('progressbar').count()).toBe(0);
      expect(await page.locator('.release-update').textContent()).not.toContain('late-initial-after-read-error');
    } finally {
      await context.close();
    }
  }, 30000);
});
