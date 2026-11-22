import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('reads back a lost preparation reply without resubmitting or accepting another attempt history', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { NativeUndispatchedRetryPanel } from './NativeUndispatchedRetryPanel.jsx';
      const original = { error: '原合成失败', sessionId: 'old-session', requestId: 'old-request' };
      const terminalEvidence = { errorCode: 'native-text-model-request-not-authorized' };
      const expected = 'a'.repeat(64);
      const saved = { handoffId: 'task', receiptId: 'new-receipt', createdAt: '2026-11-22T00:00:00Z',
        previewDigest: expected, previousExecution: original, terminalEvidence };
      const older = { ...saved, receiptId: 'older-receipt', previewDigest: 'b'.repeat(64) };
      window.fixture = { prepares: [], verified: false, refreshed: [] };
      const adapter = {
        async listUndispatchedNativeRetryHistory() { return window.fixture.verified ? [older, saved] : [older]; },
        async previewUndispatchedNativeRetry() {
          return { previewDigest: expected, execution: original, terminalEvidence };
        },
        async prepareUndispatchedNativeRetry(input) {
          window.fixture.prepares.push(input);
          throw Error('合成回包丢失');
        },
      };
      function Fixture() {
        const [status, setStatus] = useState('failed');
        return <NativeUndispatchedRetryPanel adapter={adapter} handoff={{ id: 'task', execution: { status } }}
          onPrepared={async (handoffId) => {
            window.fixture.refreshed.push(handoffId);
            if (window.fixture.refreshed.length === 1) throw Error('合成工作区读回失败');
            setStatus('pending');
          }} />;
      }
      createRoot(document.getElementById('root')).render(<Fixture />);
    ` }, define: { 'process.env.NODE_ENV': '"test"' }, bundle: true, platform: 'browser', format: 'iife', write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(3500);
    await page.route('**/*', (route) => route.abort());
    await page.setContent('<html lang="zh"><main id="root"></main></html>');
    await page.addScriptTag({ content: bundle });
    await page.getByRole('button', { name: '核对派发前失败' }).click();
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: '保留失败并恢复待启动' }).click();
    const verify = page.getByRole('button', { name: '核对重新准备结果' });
    await verify.waitFor();
    expect(await page.getByRole('button', { name: '核对派发前失败' }).count()).toBe(0);
    await verify.click();
    await page.getByText(/重新准备结果尚未确认/).waitFor();
    expect(await page.evaluate(() => window.fixture.refreshed)).toEqual([]);
    await page.evaluate(() => { window.fixture.verified = true; });
    await verify.click();
    await page.getByText(/已确认重新准备；暂时无法读取当前任务状态/).waitFor();
    expect(await page.getByText('new-receipt', { exact: true }).count()).toBe(1);
    expect(await page.getByRole('button', { name: '核对派发前失败' }).count()).toBe(0);
    expect(await verify.count()).toBe(0);
    await page.getByRole('button', { name: '重新读取任务状态' }).click();
    await page.getByText(/已保留旧失败并恢复待启动/).waitFor();
    expect(await page.getByText(/已保留的失败尝试/).count()).toBe(2);
    expect(await page.evaluate(() => window.fixture)).toEqual({
      prepares: [{ handoffId: 'task', expectedPreviewDigest: 'a'.repeat(64), reviewed: true }],
      refreshed: ['task', 'task'], verified: true,
    });
  } finally {
    await browser.close();
  }
}, 30_000);
