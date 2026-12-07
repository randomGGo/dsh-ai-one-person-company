import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('opens task diagnostics destinations and retries older model receipts in place', async () => {
  const bundle = await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import './workbench.css';
      import './interface.css';
      import { Workbench } from './Workbench.jsx';
      const card = { id: 'card-receipt', title: '合成回执卡片', projectName: '合成项目', metrics: [] };
      const handoff = { id: 'receipt-task', requestId: 'saved-request', goal: '合成诊断任务', cardId: card.id,
        createdAt: '2026-11-24T08:00:00.000Z', snapshot: { card, agent: { name: '合成 Agent' } },
        execution: { status: 'failed', sessionId: 'synthetic-session', requestId: 'synthetic-model-request',
          telemetry: { nativeModelUsage: { version: 1, source: 'dsh-native-llm-stream',
            scope: 'current-execution-recorded-native-dispatches', status: 'partial',
            knownAttemptCount: 1, attemptCount: 2, usage: { inputTokens: 123, outputTokens: 45 } } } } };
      window.reads = [];
      const adapter = {
        getWorkspace: async () => ({ cards: [card], agents: [], handoffs: [handoff], executionPlatformPreflightCapability: true }),
        getHandoff: async () => handoff,
        getExecutionPlatformPreflight: async ({ handoffId }) => ({ handoffId, hostOs: { platform: 'win32' } }),
        listTaskModelRequestReceipts: input => new Promise(resolve => window.reads.push({ input, resolve })),
      };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
    ` },
    outfile: 'receipt-fixture.js', bundle: true, platform: 'browser', write: false,
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  });
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const p = await browser.newPage({ viewport: { width: 1040, height: 660 }, serviceWorkers: 'block' });
    p.setDefaultTimeout(4500);
    await p.route('**/*', route => route.abort());
    await p.setContent('<!doctype html><html lang="zh"><meta charset="UTF-8"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div></html>');
    await p.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.css')).text });
    await p.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });
    await p.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
    await p.getByRole('button', { name: /合成诊断任务/ }).press('Enter');
    const diagnostics = p.locator('.task-diagnostics');
    if (!await diagnostics.locator('summary').isVisible()) await p.getByText('任务记录与设置', { exact: true }).press('Enter');
    const usage = p.getByRole('region', { name: '本任务 Token 用量' });
    await usage.getByText(/未缓存输入 123 · 输出 45 · 总计 未提供（部分记录） · 1\/2 次有回执/u).waitFor();
    const platform = p.locator('#task-diagnostic-platform-receipt-task');
    const platformSummary = platform.locator(':scope > summary');
    expect(await platformSummary.isVisible()).toBe(false);
    await diagnostics.locator('summary').press('Enter');
    await diagnostics.getByRole('link', { name: '查看文件工具和隔离证据', exact: true }).press('Enter');
    await platformSummary.and(p.locator(':focus')).waitFor();
    await platform.getByText(/当前主机.*Windows/u).waitFor();
    expect(await p.locator('.task-technical-history').getAttribute('open')).not.toBeNull();
    await usage.getByRole('button', { name: '查看耗时与模型回执', exact: true }).press('Enter');
    const telemetry = p.locator('#task-diagnostic-telemetry-receipt-task');
    expect(await telemetry.getAttribute('open')).not.toBeNull();
    expect(await p.locator('.task-technical-history').getAttribute('open')).not.toBeNull();
    await telemetry.locator(':scope > summary').and(p.locator(':focus')).waitFor();
    expect(await p.evaluate(() => location.hash)).toBe('');
    const receipts = telemetry.locator('details[aria-label="模型请求回执"]');
    await receipts.locator(':scope > summary').press('Enter');
    const read = receipts.getByRole('button', { name: '读取本任务回执', exact: true });
    await read.press('Enter');
    await receipts.getByRole('status').filter({ hasText: '正在读取本机回执' }).waitFor();
    await read.and(p.locator(':focus')).waitFor();
    await read.press('Enter');
    expect(await p.evaluate(() => window.reads.length)).toBe(1);
    await p.evaluate(() => {
      window.makePage = (sequences, nextBeforeSeq) => ({ handoffId: 'receipt-task', nextBeforeSeq,
        items: sequences.map((seq) => ({ seq, provider: 'SYN-PROVIDER', model: '合成模型 ' + seq, modelRequest: seq,
          status: 'reported', finish: 'completed', sessionId: 'synthetic-session', requestId: 'synthetic-model-request' })) });
      window.reads[0].resolve(window.makePage(Array.from({ length: 30 }, (_, index) => 100 - index), 71));
    });
    const older = receipts.getByRole('button', { name: '读取更早回执', exact: true });
    await older.press('Enter');
    const error = receipts.getByRole('alert').filter({ hasText: '更早的模型回执读取超时' });
    await error.waitFor({ timeout: 17_000 });
    expect(await error.evaluate(el => el.nextElementSibling?.textContent)).toBe('读取更早回执');
    expect(await receipts.locator('ol > li').count()).toBe(30);
    await older.and(p.locator(':focus')).waitFor();
    await older.press('Enter');
    await p.waitForFunction(() => window.reads.length === 3);
    await p.evaluate(() => {
      window.reads[2].resolve(window.makePage([70, 69], null));
      window.reads[1].resolve(window.makePage([19], null));
    });
    const rows = receipts.locator('ol > li');
    await rows.filter({ hasText: '合成模型 70' }).and(p.locator(':focus')).waitFor();
    expect(await rows.count()).toBe(32);
    expect(await rows.filter({ hasText: '合成模型 19' }).count()).toBe(0);
    expect(await p.evaluate(() => window.reads.map(item => item.input))).toEqual(
      [null, 71, 71].map(beforeSeq => ({ handoffId: 'receipt-task', beforeSeq, limit: 30 })),
    );
  } finally {
    await browser.close();
  }
}, 34_000);
