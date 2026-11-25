import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('reads suggestions on demand and lets a keyboard user recover from a slow list', async () => {
  const client = new URL('../src/client/', import.meta.url);
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(client), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      import { createFixtureAdapter } from '../preview/fixture.mjs';

      const adapter = createFixtureAdapter();
      const readWorkspace = adapter.getWorkspace;
      adapter.getWorkspace = async () => ({ ...await readWorkspace(), referenceSuggestionsCapability: true });
      const suggestion = {
        id: 'suggestion', title: '合成长链接建议', cardId: 'fixture', cardTitle: '合成业务卡片', cardAvailable: true,
        source: { kind: 'public', location: 'https://example.test/' + 'long-source-path-'.repeat(40) },
        rationale: '合成理由', evidence: '合成证据', verificationCost: '本机验证', status: 'pending', revision: 0,
      };
      window.fixtureReads = 0;
      adapter.listReferenceSuggestions = async () => {
        if (++window.fixtureReads === 1) {
          await new Promise(resolve => { window.finishOldRead = resolve; });
          return { items: [{ ...suggestion, title: '过期结果' }], hasMore: false };
        }
        return { items: [suggestion], hasMore: false };
      };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const startedAt = new Date().toISOString();
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server'] });
  const readPids = () => execFileSync('powershell.exe', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Process -Filter "ParentProcessId=' + process.pid
    + ' AND Name=\'msedge.exe\'" | Where-Object { $_.CommandLine -like \'*--remote-debugging-pipe*\' } | Select-Object -ExpandProperty ProcessId',
  ], { encoding: 'utf8', windowsHide: true }).trim();
  try {
    console.info('EDGE_PROCESS_RECORD', { startedAt, launcher: process.pid, pids: readPids(), purpose: 'reference suggestions fixture' });
    const page = await browser.newPage({ viewport: { width: 720, height: 680 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => route.abort());
    await page.clock.install();
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{margin:0;width:100%;height:100%}</style><div id="root"></div></html>');
    for (const name of ['workbench.css', 'interface.css']) {
      await page.addStyleTag({ content: await fs.readFile(new URL(name, client), 'utf8') });
    }
    await page.addScriptTag({ content: bundle });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^待办/ }).press('Enter');
    const disclosure = page.locator('details').filter({ has: page.getByText('参考建议与采纳反馈', { exact: true }) }).last();
    const summary = disclosure.locator(':scope > summary');
    await summary.waitFor();
    await page.clock.runFor(100);
    expect(await page.evaluate(() => window.fixtureReads)).toBe(0);
    await summary.press('Enter');
    await disclosure.getByRole('status').filter({ hasText: '正在读取参考建议' }).waitFor();
    await expect.poll(() => page.evaluate(() => window.fixtureReads)).toBe(1);
    await page.clock.runFor(15_001);
    await disclosure.getByRole('alert').filter({ hasText: '读取参考建议超过 15 秒' }).waitFor();
    const retry = disclosure.getByRole('button', { name: '重试读取建议', exact: true });
    await retry.press('Enter');
    const result = disclosure.getByRole('button', { name: '合成长链接建议', exact: true });
    await result.waitFor();
    expect(await disclosure.getByRole('button', { name: '刷新建议', exact: true })
      .evaluate(button => button === document.activeElement)).toBe(true);
    expect(await page.evaluate(() => window.fixtureReads)).toBe(2);
    await page.evaluate(() => window.finishOldRead());
    await page.clock.runFor(100);
    expect(await disclosure.getByRole('button', { name: '过期结果', exact: true }).count()).toBe(0);

    await result.press('Enter');
    const detail = disclosure.getByRole('region', { name: '参考建议详情' });
    await page.emulateMedia({ forcedColors: 'active' });
    expect(await result.getAttribute('aria-pressed')).toBe('true');
    expect(await result.evaluate(button => parseFloat(getComputedStyle(button).borderInlineStartWidth))).toBe(3);
    await page.emulateMedia({ forcedColors: 'none' });
    const link = detail.getByRole('link');
    expect(await link.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const section = element.closest('section').getBoundingClientRect();
      return [...range.getClientRects()].every(rect => rect.x >= section.x && rect.right <= section.right);
    })).toBe(true);
    const note = detail.getByRole('textbox', { name: '反馈理由' });
    await note.fill('保留尚未提交的反馈草稿');
    await summary.press('Enter');
    await summary.press('Enter');
    expect(await note.inputValue()).toBe('保留尚未提交的反馈草稿');
    expect(await page.evaluate(() => window.fixtureReads)).toBe(2);
  } finally {
    await browser.close();
    expect(readPids()).toBe('');
  }
}, 20000);
