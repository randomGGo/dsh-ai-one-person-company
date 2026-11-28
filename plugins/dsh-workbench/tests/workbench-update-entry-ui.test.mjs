import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

const client = new URL('../src/client/', import.meta.url);
const css = ['workbench.css', 'interface.css', 'release-center.css', 'desktop-settings.css']
  .map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');

it('opens the update page through one stable affordance and rechecks metadata on return', async () => {
  const bundle = (await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const adapter = createFixtureAdapter();
    let current = { operationStatus: 'idle', channel: 'stable', currentVersion: '0.1.1', updateAvailable: false };
    window.updates = { metadata: 0, forced: 0, downloads: 0 };
    window.imports = [];
    adapter.importOfflineUpdatePackage = async input => {
      window.imports.push(input);
      return (current = { ...current, dshCompatibility: '0.2.2-rc.5', stagedVersionRelation: 'newer',
        importedPackageVerificationAvailable: true, message: '离线包已暂存，发行来源待核对。',
        staged: { version: '0.1.2', channel: 'stable', status: 'pending-safe-install-source-unverified',
          receipt: { dshCompatibility: '0.2.2-rc.5', reviewedRecovery: true, zipSha256: 'a'.repeat(64) } } });
    };
    adapter.verifyImportedUpdatePackage = async () => current;
    if (window.fixtureMetadata) adapter.refreshUpdateMetadata = () => {
      window.updates.forced += 1;
      window.checkRouteVisible = Boolean(document.querySelector('#ai-workspace-release:not([hidden]) .release-center')?.getBoundingClientRect().width);
      return new Promise((resolve, reject) => {
        window.finishForced = (result) => {
          if (result === 'failure') { current = { ...current, updateAvailable: false, lastCheckOutcome: 'failed' }; reject(new Error('offline')); return; }
          current = { ...current, releaseRetryAt: null, updateAvailable: result === 'new', lastCheckOutcome: 'checked',
            latest: {version: result === 'new' ? '0.1.2' : '0.1.1', status: result === 'new' ? 'available' : 'up-to-date', channel: current.channel} };
          current.latestPublished = {version: current.latest.version, channel: current.channel};
          current.newerReleasePublished = result === 'new';
          resolve(current);
        };
      });
    };
    adapter.getUpdateState = async () => current;
    adapter.setUpdateChannel = async ({channel}) => (current = { ...current, channel, updateAvailable: false, latest: null, latestPublished: null, newerReleasePublished: false });
    adapter.checkForUpdates = async () => { window.updates.downloads += 1; return current; };
    if (window.fixtureMetadata) adapter.checkForUpdateMetadata = () => {
      window.updates.metadata += 1;
      return new Promise((resolve, reject) => {
        window.finishMetadata = (result) => {
          if (result === 'failure') { reject(new Error('offline')); return; }
          if (result === 'stale-stable') {
            resolve({ ...current, channel: 'stable', updateAvailable: true, newerReleasePublished: true, lastCheckOutcome: 'checked',
              latestPublished: { version: '0.1.5', channel: 'stable' } });
            return;
          }
          if (result === 'rate-limited' || result === 'release-notice') {
            const notice = result === 'release-notice';
            current = { ...current, latestPublished: { version: '0.1.5', channel: 'stable', ...(notice && { source: 'notice' }) },
              lastCheckOutcome: 'failed', newerReleasePublished: notice,
              message: 'update-release-rate-limited', releaseRetryAt: new Date(Date.now() + 120_000).toISOString() };
            reject(new Error('update-release-rate-limited'));
            return;
          }
          const newer = result === 'new' || result === 'bridge';
          current = { ...current, updateAvailable: newer, lastCheckOutcome: 'checked',
            latest: { version: newer ? '0.1.2' : '0.1.1', status: newer ? 'available' : 'up-to-date', channel: current.channel } };
          current.latestPublished = { version: result === 'bridge' ? '0.1.5' : current.latest.version, channel: current.channel };
          current.newerReleasePublished = newer;
          resolve(current);
        };
      });
    };
    createRoot(document.getElementById('root')).render(<React.StrictMode><Workbench adapter={adapter} preview /></React.StrictMode>);
  `, resolveDir: fileURLToPath(client), loader: 'jsx' }, bundle: true, platform: 'browser', format: 'iife',
    loader: { '.css': 'empty' }, write: false, define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    for (const [width, outcome] of [[900, 'new'], [760, 'bridge'], [1366, 'current'], [2048, 'failure'], [760, 'unsupported'], [760, 'rate-limited'], [760, 'release-notice']]) {
      const discoveredUpdate = outcome === 'new' || outcome === 'bridge';
      const publishedVersion = outcome === 'bridge' ? '0.1.5' : '0.1.2';
      const page = await browser.newPage({ viewport: { width, height: 620 }, serviceWorkers: 'block' });
      page.setDefaultTimeout(4500);
      await page.route('**/*', route => route.abort());
      await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div>');
      await page.evaluate(enabled => { window.fixtureMetadata = enabled; }, outcome !== 'unsupported');
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: bundle });
      const entry = page.locator('.workbench-update-entry');
      const currentVersion = page.locator('.workbench-build-meta > summary');
      const latestVersion = page.locator('.workbench-latest-version');
      const reads = () => page.evaluate(() => window.updates);
      await entry.waitFor();
      expect(await entry.count()).toBe(1);
      const gap = await entry.evaluate(el => el.closest('header').getBoundingClientRect().right - el.getBoundingClientRect().right);
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThanOrEqual(16);
      expect(await entry.textContent()).toBe('检查更新');
      expect(await currentVersion.textContent()).toMatch(/^当前版本 0\.1\./);
      expect(await latestVersion.textContent()).toBe(outcome === 'unsupported' ? '最新稳定版 待查询' : '最新稳定版 查询中…');
      const heading = page.getByRole('heading', { name: '版本与更新', exact: true });
      expect(await heading.isVisible()).toBe(false);
      await entry.focus();
      const waiting = outcome === 'rate-limited' || outcome === 'release-notice';
      if (waiting) await page.clock.install();
      if (outcome !== 'unsupported') {
        await expect.poll(reads).toEqual({ metadata: 1, forced: 0, downloads: 0 });
        await page.evaluate(value => window.finishMetadata(value), outcome);
      }
      await expect.poll(() => latestVersion.textContent()).toBe(discoveredUpdate ? `最新稳定版 ${publishedVersion}`
        : outcome === 'current' ? '最新稳定版 0.1.1'
          : outcome === 'rate-limited' ? '最新稳定版 0.1.5（上次查询）'
            : outcome === 'release-notice' ? '最新稳定版 0.1.5（发行公告）'
              : outcome === 'unsupported' ? '最新稳定版 待查询' : '最新稳定版 暂未查到');
      expect(await entry.textContent()).toBe(discoveredUpdate || outcome === 'release-notice' ? '查看更新' : '检查更新');
      if (discoveredUpdate || outcome === 'current') expect(await currentVersion.textContent()).toBe('当前版本 0.1.1');
      if (outcome === 'bridge') {
        await page.setViewportSize({ width: 480, height: 620 });
        expect(await latestVersion.isVisible()).toBe(true);
        expect(await entry.isVisible()).toBe(true);
        expect(await page.locator('.workbench').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        await page.setViewportSize({ width, height: 620 });
      }
      expect(await entry.evaluate(el => el === document.activeElement)).toBe(true);
      expect(await heading.isVisible()).toBe(false);
      await entry.press('Enter');
      await heading.waitFor();
      expect(await heading.evaluate(el => el === document.activeElement)).toBe(true);
      expect(await page.getByRole('navigation', { name: '工作台设置页面' }).getByRole('button', { name: /版本与更新/ }).getAttribute('aria-pressed')).toBe('true');
      expect(await page.locator('.release-center').evaluate(el => [...el.children].map(item => item.className)))
        .toEqual(['release-center-heading', 'release-update', 'release-notice']);
      expect(await page.getByRole('region', { name: '本机诊断信息' }).isVisible()).toBe(false);
      const outcomeStatus = page.locator('.release-metadata-feedback');
      if (waiting) {
        const notice = outcome === 'release-notice';
        await expect.poll(() => outcomeStatus.textContent()).toMatch(notice
          ? /暂时无法核对更新包。.+后可重试。/u : /GitHub 暂时限制更新查询。.+后可重试。/u);
        expect(await page.locator('.release-version').textContent())
          .toContain(notice ? '最新稳定版 0.1.5（发行公告）' : '上次查到的最新稳定版 0.1.5');
        const source = page.getByRole('link', { name: notice ? '查看发行公告' : '查看发行记录', exact: true });
        expect(await source.getAttribute('href'))
          .toBe('https://github.com/randomGGo/dsh-ai-one-person-company/releases' + (notice ? '/tag/v0.1.5' : ''));
        expect(await source.evaluate(el => el.classList.contains('button-primary'))).toBe(notice);
        expect(await page.getByRole('button', { name: '下载更新', exact: true }).count()).toBe(0);
        expect(await reads()).toEqual({ metadata: 1, forced: 0, downloads: 0 });
        const check = page.getByRole('button', { name: '检查更新', exact: true }).and(page.locator('.release-center-heading button'));
        expect(await check.getAttribute('aria-disabled')).toBe('true');
        await check.press('Enter');
        expect(await reads()).toEqual({ metadata: 1, forced: 0, downloads: 0 });
        const importFile = page.locator('.release-update > .release-update-download-actions').getByLabel('导入离线 ZIP');
        expect(await importFile.isEnabled()).toBe(true);
        expect(await page.getByRole('region', { name: '本机诊断信息' }).isVisible()).toBe(false);
        if (notice) {
          await importFile.setInputFiles({ name: 'ai-workbench-update.zip', mimeType: 'application/zip', buffer: Buffer.from('fixture') });
          await page.getByRole('status').filter({ hasText: '离线包已暂存，发行来源待核对。' }).waitFor();
          expect(await page.evaluate(() => window.imports.map(item => item.fileName))).toEqual(['ai-workbench-update.zip']);
          expect(await page.getByRole('button', { name: '核对更新包来源', exact: true }).getAttribute('aria-disabled')).toBe('true');
          expect(await page.getByRole('button', { name: /升级到/ }).count()).toBe(0);
        }
        await page.clock.fastForward(120_100);
        await expect.poll(() => check.getAttribute('aria-disabled')).toBe('false');
        expect(await outcomeStatus.textContent()).toBe(notice ? '现在可以核对已导入更新包的来源。' : '现在可以重新检查更新。');
        expect(await reads()).toEqual({ metadata: 1, forced: 0, downloads: 0 });
        if (notice) expect(await page.getByRole('button', { name: '核对更新包来源', exact: true }).getAttribute('aria-disabled')).toBe('false');
        await check.press('Enter');
        await expect.poll(reads).toEqual({ metadata: 1, forced: 1, downloads: 0 });
        await page.evaluate(() => window.finishForced('new'));
        await page.getByRole('button', { name: '下载更新', exact: true }).waitFor();
        expect(await page.locator('.workbench').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        await page.close();
        continue;
      }
      if (discoveredUpdate) {
        expect(await page.locator('.release-version').textContent()).toContain('当前安装 0.1.1');
        expect(await page.locator('.release-version').textContent()).toContain(`最新稳定版 ${publishedVersion}`);
        const notice = outcome === 'bridge' ? '可先更新到 0.1.2。' : '有新版本 0.1.2 可下载。';
        await expect.poll(() => outcomeStatus.textContent()).toBe(notice);
        expect(await page.getByText(notice, { exact: true }).count()).toBe(1);
        expect(await page.getByRole('button', { name: '下载更新', exact: true }).isVisible()).toBe(true);
        expect(await page.getByText(/最近确认的发行版本/).count()).toBe(0);
      }
      if (outcome === 'unsupported') await outcomeStatus.getByText(/请在 DSH 插件里检查更新/).waitFor();
      if (outcome === 'current' || outcome === 'failure') {
        await expect.poll(() => outcomeStatus.textContent()).toContain('正在检查更新');
        expect(await page.evaluate(() => window.checkRouteVisible)).toBe(true);
        await entry.press('Enter');
        await expect.poll(reads).toEqual({ metadata: 1, forced: 1, downloads: 0 });
        await page.evaluate(value => window.finishForced(value), outcome === 'current' ? 'current' : 'failure');
        await expect.poll(() => outcomeStatus.textContent()).toContain(outcome === 'current' ? '当前版本暂无可用更新' : '无法检查更新');
      }
      if (discoveredUpdate) {
        if (outcome === 'bridge') {
          await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await expect.poll(() => reads().then(calls => calls.metadata)).toBe(2);
        }
        await page.getByText('高级选项与诊断', { exact: true }).click();
        await page.getByLabel('更新渠道', {exact: true}).selectOption('test');
        await expect.poll(() => entry.textContent()).toBe('检查更新');
        if (outcome === 'bridge') {
          await expect.poll(() => latestVersion.textContent()).toBe('最新测试版 暂未查到');
          await page.evaluate(async () => {
            window.finishMetadata('stale-stable');
            await new Promise(requestAnimationFrame);
          });
          expect(await latestVersion.textContent()).toBe('最新测试版 暂未查到');
          expect(await entry.textContent()).toBe('检查更新');
        }
      }
      const settingsNav = page.getByRole('navigation', { name: '工作台设置页面' });
      await settingsNav.getByRole('button', {name: /任务调度/}).click();
      if (outcome !== 'unsupported') {
        await settingsNav.getByRole('button', { name: /版本与更新/ }).click();
        await heading.waitFor();
        expect((await reads()).forced).toBe(discoveredUpdate ? 0 : 1);
      }
      await entry.press('Enter');
      await heading.waitFor();
      expect(await heading.evaluate(el => el === document.activeElement)).toBe(true);
      if (outcome !== 'unsupported') {
        await expect.poll(() => reads().then(calls => calls.forced)).toBe(discoveredUpdate ? 1 : 2);
        await page.evaluate(() => window.finishForced('new'));
        await expect.poll(() => latestVersion.textContent()).toBe(discoveredUpdate ? '最新测试版 0.1.2' : '最新稳定版 0.1.2');
        expect(await entry.textContent()).toBe('查看更新');
        await expect.poll(() => outcomeStatus.textContent()).toContain('可下载');
      }
      const nav = page.getByRole('navigation', { name: '工作台主导航' });
      await nav.getByRole('button', { name: /Agent 设置/ }).click();
      await page.locator('.agent-desktop-member-actions .button').first().click();
      const name = page.locator('.agent-management-form').getByLabel('名称', { exact: true });
      await name.fill('未保存合成成员名称');
      await entry.press('Enter');
      await page.getByText('当前有未保存草稿；保存或放弃后再切换视图', { exact: true }).waitFor();
      expect(await name.inputValue()).toBe('未保存合成成员名称');
      expect(await heading.isVisible()).toBe(false);
      expect(await reads()).toEqual({ metadata: outcome === 'unsupported' ? 0 : outcome === 'bridge' ? 2 : 1, forced: outcome === 'unsupported' ? 0 : discoveredUpdate ? 1 : 2, downloads: 0 });
      if (outcome === 'current') {
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.fixtureVisibility });
          window.fixtureVisibility = 'hidden';
          document.dispatchEvent(new Event('visibilitychange'));
          window.dispatchEvent(new Event('focus'));
        });
        expect(await reads()).toEqual({ metadata: 1, forced: 2, downloads: 0 });
        await page.evaluate(() => {
          window.fixtureVisibility = 'visible';
          document.dispatchEvent(new Event('visibilitychange'));
          window.dispatchEvent(new Event('focus'));
        });
        await expect.poll(reads).toEqual({ metadata: 2, forced: 2, downloads: 0 });
        await page.evaluate(() => {
          window.dispatchEvent(new Event('focus'));
          window.finishMetadata('bridge');
        });
        await expect.poll(() => latestVersion.textContent()).toBe('最新稳定版 0.1.5');
        expect(await entry.textContent()).toBe('查看更新');
        expect(await name.inputValue()).toBe('未保存合成成员名称');
        expect(await reads()).toEqual({ metadata: 2, forced: 2, downloads: 0 });
      }
      expect(await page.locator('.workbench').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 40_000);
