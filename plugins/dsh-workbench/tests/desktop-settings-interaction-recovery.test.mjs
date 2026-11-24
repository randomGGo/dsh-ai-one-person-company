import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('supports keyboard save retry for scheduling and keyboard read retry for local task snapshots', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import './workbench.css';
      import './interface.css';
      import { AiWorkspacePage } from './WorkspacePages.jsx';
      function Harness() {
        const [settings, setSettings] = useState({ maxConcurrent: 1, activeCount: 0, parkedCount: 0 });
        const [draft, setDraft] = useState(null);
        const [busy, setBusy] = useState(false);
        const [error, setError] = useState('');
        const adapter = window.adapter;
        const save = async (maxConcurrent) => {
          setBusy(true); setError('');
          try {
            const saved = await adapter.setExecutionConcurrency({ maxConcurrent });
            if (saved?.maxConcurrent !== maxConcurrent) throw new Error('合成读回不一致');
            setSettings(saved); setDraft(null);
          } catch (reason) { setError(reason.message); }
          finally { setBusy(false); }
        };
        return <div>{error && <p role="alert">{error}</p>}<AiWorkspacePage adapter={adapter} busy={busy}
          executionSettings={settings} executionLimitDraft={draft} onExecutionLimitDraftChange={setDraft}
          onSetExecutionConcurrency={save} cards={[]} preview /></div>;
      }
      createRoot(document.getElementById('root')).render(<Harness />);
    ` }, outfile: 'fixture.js', bundle: true, platform: 'browser', write: false,
  });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><main class="workbench"><div id="root" style="height:100%;display:flex"></div></main>');
    const css = bundle.outputFiles.find(file => file.path.endsWith('.css'))?.text;
    if (css) await page.addStyleTag({ content: css });
    await page.evaluate(() => {
      window.scheduleCalls = [];
      window.snapshotCalls = 0;
      window.snapshotRequests = [];
      window.adapter = {
        setExecutionConcurrency: async ({ maxConcurrent }) => {
          window.scheduleCalls.push(maxConcurrent);
          if (window.scheduleCalls.length === 1) throw new Error('合成调度保存失败');
          return { maxConcurrent, activeCount: 0, parkedCount: 0 };
        },
        getMobileSharingPreview: () => {
          window.snapshotCalls += 1;
          return new Promise((resolve, reject) => window.snapshotRequests.push({ resolve, reject }));
        },
      };
    });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });

    const navigation = page.getByRole('navigation', { name: '工作台设置页面' });
    const scheduleTab = navigation.getByRole('button', { name: /任务调度/ });
    await scheduleTab.press('Enter');
    expect(await scheduleTab.getAttribute('aria-pressed')).toBe('true');
    const limit = page.getByRole('spinbutton', { name: '最多同时跑几个任务' });
    const saveButton = page.getByRole('button', { name: '保存调度设置' });
    await limit.fill('2');
    await limit.press('Enter');
    await page.getByRole('alert').getByText('合成调度保存失败', { exact: true }).waitFor();
    expect(await limit.inputValue()).toBe('2');
    expect(await saveButton.isEnabled()).toBe(true);
    expect(await page.evaluate(() => window.scheduleCalls)).toEqual([2]);
    await limit.press('Enter');
    await page.getByText('当前已保存：2 个。没有待保存的更改。', { exact: true }).waitFor();
    expect(await page.evaluate(() => window.scheduleCalls)).toEqual([2, 2]);
    expect(await saveButton.isEnabled()).toBe(false);

    const snapshotTab = navigation.getByRole('button', { name: /任务快照/ });
    await snapshotTab.press('Enter');
    expect(await snapshotTab.getAttribute('aria-pressed')).toBe('true');
    const readSnapshot = page.locator('.mobile-sharing-preview button');
    await readSnapshot.focus();
    await readSnapshot.press('Enter');
    await page.getByText('正在读取本机任务记录。', { exact: true }).waitFor();
    await expect.poll(() => page.evaluate(() => window.snapshotCalls)).toBe(1);
    expect(await readSnapshot.isDisabled()).toBe(true);
    await page.evaluate(() => window.snapshotRequests[0].reject(new Error('synthetic host unavailable')));
    await page.getByRole('alert').getByText('本次读取失败或返回格式不受支持', { exact: false }).waitFor();
    expect(await readSnapshot.isEnabled()).toBe(true);

    await readSnapshot.focus();
    await readSnapshot.press('Enter');
    await page.getByText('正在读取本机任务记录。', { exact: true }).waitFor();
    await expect.poll(() => page.evaluate(() => window.snapshotCalls)).toBe(2);
    await page.evaluate(() => window.snapshotRequests[1].resolve({
      mode: 'local-preview-only',
      snapshot: { schemaVersion: 1, asOf: '合成读取时间', asOfBasis: 'host-workspace-read', tasks: [] },
      coverage: { limit: 100, hasMore: false },
    }));
    await page.getByText('本机任务快照已读取。', { exact: true }).waitFor();
    expect(await page.getByText('合成读取时间', { exact: true }).count()).toBe(1);
    expect(await page.evaluate(() => window.snapshotCalls)).toBe(2);
  } finally {
    await browser.close();
  }
}, 20_000);
