import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('reads back uncertain scheduling writes and recovers local task snapshots by keyboard', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import './workbench.css';
      import './interface.css';
      import './desktop-settings.css';
      import { Workbench } from './Workbench.jsx';
      createRoot(document.getElementById('root')).render(<Workbench adapter={window.adapter} preview />);
    ` }, outfile: 'fixture.js', bundle: true, platform: 'browser', write: false,
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div>');
    const css = bundle.outputFiles.find(file => file.path.endsWith('.css'))?.text;
    if (css) await page.addStyleTag({ content: css });
    await page.evaluate(() => {
      window.scheduleCalls = [];
      window.snapshotCalls = 0;
      window.snapshotRequests = [];
      let maxTasks = null;
      window.readCount = 0;
      window.adapter = {
        getWorkspace: async () => {
          window.readCount++;
          if (window.failNextWorkspaceRead) { window.failNextWorkspaceRead = false; throw new Error('合成读回失败'); }
          return { cards: [], agents: [], handoffs: [],
            ...(maxTasks ? { executionSettings: { maxConcurrent: maxTasks, activeCount: 0, parkedCount: 0 } } : {}) };
        },
        setExecutionConcurrency: ({ maxConcurrent }) => {
          window.scheduleCalls.push(maxConcurrent);
          return new Promise((resolve, reject) => {
            window.finishSchedule = (outcome) => {
              if (outcome !== 'not-saved') maxTasks = maxConcurrent;
              if (outcome !== 'saved') reject(new Error('合成调度回执丢失'));
              else resolve({ maxConcurrent, activeCount: 0, parkedCount: 0 });
            };
          });
        },
        getMobileSharingPreview: () => {
          window.snapshotCalls += 1;
          return new Promise((resolve, reject) => window.snapshotRequests.push({ resolve, reject }));
        },
      };
      window.loadSchedule = () => { maxTasks = 1; };
    });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });

    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: '工作台设置' }).click();
    const navigation = page.getByRole('navigation', { name: '工作台设置页面' });
    const scheduleTab = navigation.getByRole('button', { name: /任务调度/ });
    await scheduleTab.press('Enter');
    expect(await scheduleTab.getAttribute('aria-pressed')).toBe('true');
    const limit = page.getByRole('spinbutton', { name: '最多同时跑几个任务' });
    const saveButton = page.getByRole('button', { name: '保存调度设置' });
    const recheck = page.getByRole('button', { name: '重新读取工作台', exact: true });
    await recheck.waitFor();
    expect(await saveButton.count()).toBe(0);
    await page.evaluate(() => window.loadSchedule());
    await recheck.press('Enter');
    await limit.and(page.locator(':focus')).waitFor();
    await limit.fill('2');
    await limit.press('Enter');
    await page.getByRole('status').filter({ hasText: '等待 DSH 回执' }).waitFor();
    await limit.and(page.locator(':focus')).waitFor();
    await limit.press('Enter');
    expect(await page.evaluate(() => window.scheduleCalls)).toEqual([2]);
    await page.evaluate(() => window.finishSchedule('lost-after-save'));
    await page.getByRole('alert').filter({ hasText: '暂未确认本次保存' }).waitFor();
    expect(await limit.inputValue()).toBe('2');
    expect(await saveButton.isDisabled()).toBe(true);
    const recoveryButton = await recheck.boundingBox();
    const input = await limit.boundingBox();
    expect(Math.abs(recoveryButton.x - input.x)).toBeLessThan(4);
    await page.evaluate(() => { window.failNextWorkspaceRead = true; });
    await recheck.press('Enter');
    await page.getByText(/本次刷新失败/).waitFor();
    expect(await limit.inputValue()).toBe('2');
    expect(await saveButton.isDisabled()).toBe(true);
    await recheck.press('Enter');
    await page.getByText('当前已保存：2 个。没有待保存的更改。', { exact: true }).waitFor();
    await limit.and(page.locator(':focus')).waitFor();
    expect(await page.evaluate(() => window.scheduleCalls)).toEqual([2]);
    await limit.fill('3');
    await limit.press('Enter');
    await page.evaluate(() => window.finishSchedule('not-saved'));
    await page.getByRole('alert').filter({ hasText: '暂未确认本次保存' }).waitFor();
    await recheck.press('Enter');
    await page.getByText('当前已保存：2 个。新上限尚未保存，只保留在当前工作台。', { exact: true }).waitFor();
    expect(await limit.inputValue()).toBe('3');
    expect(await saveButton.isEnabled()).toBe(true);
    await limit.press('Enter');
    await page.evaluate(() => window.finishSchedule('saved'));
    await page.getByText('调度设置已保存。', { exact: true }).waitFor();
    expect(await page.evaluate(() => window.scheduleCalls)).toEqual([2, 3, 3]);

    const snapshotTab = navigation.getByRole('button', { name: /任务快照/ });
    await snapshotTab.press('Enter');
    expect(await snapshotTab.getAttribute('aria-pressed')).toBe('true');
    const readSnapshot = page.locator('.mobile-sharing-preview button');
    await readSnapshot.focus();
    await readSnapshot.press('Enter');
    await page.getByText('正在读取本机任务记录。', { exact: true }).waitFor();
    await expect.poll(() => page.evaluate(() => window.snapshotCalls)).toBe(1);
    expect(await readSnapshot.isDisabled()).toBe(true);
    await readSnapshot.and(page.locator(':focus')).waitFor({ timeout: 1800 });
    await page.evaluate(() => window.snapshotRequests[0].reject(new Error('synthetic host unavailable')));
    await page.getByRole('alert').getByText('本次读取失败或返回格式不受支持', { exact: false }).waitFor();
    expect(await readSnapshot.isEnabled()).toBe(true);

    await readSnapshot.focus();
    await readSnapshot.press('Enter');
    await page.getByText('正在读取本机任务记录。', { exact: true }).waitFor();
    await expect.poll(() => page.evaluate(() => window.snapshotCalls)).toBe(2);
    await page.evaluate(() => window.snapshotRequests[1].resolve({
      mode: 'local-preview-only',
      snapshot: { schemaVersion: 1, asOf: '2026-11-24T09:00:00.000Z', asOfBasis: 'host-workspace-read', tasks: [] },
      coverage: { limit: 100, hasMore: false },
    }));
    await page.getByText('本机任务快照已读取。', { exact: true }).waitFor();
    const previous = page.locator('time[datetime="2026-11-24T09:00:00.000Z"]');
    expect(await previous.count()).toBe(1);
    expect(await page.evaluate(() => window.snapshotCalls)).toBe(2);

    await readSnapshot.press('Enter');
    await page.getByText('正在读取本机任务记录。', { exact: true }).waitFor();
    expect(await previous.isVisible()).toBe(true);
    await page.getByRole('alert').filter({ hasText: '本机任务快照读取超时' }).waitFor({ timeout: 17_000 });
    expect(await previous.isVisible()).toBe(true);
    await readSnapshot.press('Enter');
    await expect.poll(() => page.evaluate(() => window.snapshotCalls)).toBe(4);
    await page.evaluate(() => {
      const result = (asOf) => ({ mode: 'local-preview-only', snapshot: { schemaVersion: 1, asOf,
        asOfBasis: 'host-workspace-read', tasks: [] }, coverage: { limit: 100, hasMore: false } });
      window.snapshotRequests[3].resolve(result('2026-11-24T09:01:00.000Z'));
      window.snapshotRequests[2].resolve(result('2026-11-24T09:00:30.000Z'));
    });
    await page.locator('time[datetime="2026-11-24T09:01:00.000Z"]').waitFor();
    expect(await page.locator('time[datetime="2026-11-24T09:00:30.000Z"]').count()).toBe(0);
    await readSnapshot.and(page.locator(':focus')).waitFor();
  } finally {
    await browser.close();
  }
}, 32_000);
