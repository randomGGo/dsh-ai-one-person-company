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
      window.fixture = { prepares: [], previews: 0, verified: false, holdHistory: false, refreshed: [] };
      window.deferred = {};
      const hold = (name) => new Promise((resolve) => { window.deferred[name] = resolve; });
      const adapter = {
        async listUndispatchedNativeRetryHistory() {
          const records = window.fixture.verified ? [older, saved] : [older];
          if (window.fixture.holdHistory) await hold('history');
          return records;
        },
        async previewUndispatchedNativeRetry() {
          if (++window.fixture.previews === 1) {
            await hold('preview');
            return { previewDigest: older.previewDigest, execution: { ...original, error: '迟到的旧预览' }, terminalEvidence };
          }
          if (window.fixture.previews === 2) throw Error('native-retry-failed-native-task-required');
          return { previewDigest: expected, execution: original, terminalEvidence };
        },
        async prepareUndispatchedNativeRetry(input) {
          window.fixture.prepares.push(input);
          await hold('prepare');
          return { handoffId: 'task', receiptId: saved.receiptId, started: false };
        },
      };
      function Fixture() {
        const [status, setStatus] = useState('failed');
        return <NativeUndispatchedRetryPanel adapter={adapter} handoff={{ id: 'task', execution: { status } }}
          onPrepared={async (handoffId, signal) => {
            window.fixture.refreshed.push(handoffId);
            await hold(window.fixture.refreshed.length === 1 ? 'refresh' : 'refreshNew');
            signal?.throwIfAborted();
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
    await page.clock.install();
    await page.route('**/*', (route) => route.abort());
    await page.setContent('<html lang="zh"><button type="button">其他任务操作</button><main id="root"></main></html>');
    await page.addScriptTag({ content: bundle });
    const inspect = page.getByRole('button', { name: '检查能否重新启动' });
    await inspect.press('Enter');
    await page.waitForFunction(() => window.deferred.preview);
    await page.clock.fastForward(15_100);
    await page.getByRole('status').filter({ hasText: '检查超过 15 秒' }).waitFor();
    expect(await inspect.evaluate(el => document.activeElement === el)).toBe(true);
    await inspect.press('Enter');
    await page.getByRole('status').filter({ hasText: '请查看原任务的故障记录' }).waitFor();
    expect(await page.getByText(/native-retry-failed-native-task-required/u).count()).toBe(0);
    await inspect.press('Enter');
    const review = page.getByRole('region', { name: '重新准备核对结果' });
    await review.waitFor();
    await expect.poll(() => review.evaluate(el => document.activeElement === el)).toBe(true);
    await review.getByText('已确认上次模型请求未发出', { exact: false }).waitFor();
    expect(await review.getByText('原合成失败', { exact: false }).isVisible()).toBe(false);
    await review.getByText('查看上次失败记录', { exact: true }).press('Enter');
    await review.getByText('原合成失败', { exact: false }).waitFor();
    await page.evaluate(() => window.deferred.preview());
    expect(await review.innerText()).not.toContain('迟到的旧预览');
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: '保留失败并恢复待启动' }).press('Enter');
    await page.waitForFunction(() => window.deferred.prepare);
    await page.getByRole('status').filter({ hasText: '正在提交重新准备' }).waitFor();
    await page.clock.fastForward(15_100);
    const verify = page.getByRole('button', { name: '核对重新准备结果' });
    await verify.waitFor();
    expect(await inspect.count()).toBe(0);
    await expect.poll(() => verify.evaluate(el => document.activeElement === el)).toBe(true);
    await page.evaluate(() => { window.fixture.holdHistory = true; });
    await verify.press('Enter');
    await page.waitForFunction(() => window.deferred.history);
    await page.clock.fastForward(15_100);
    await page.getByText(/重新准备结果尚未确认/).waitFor();
    expect(await page.evaluate(() => window.fixture.refreshed)).toEqual([]);
    await page.evaluate(() => { window.fixture.verified = true; window.fixture.holdHistory = false; });
    await verify.press('Enter');
    await page.waitForFunction(() => window.deferred.refresh);
    await page.clock.fastForward(15_100);
    await page.getByText(/已确认重新准备.*当前任务状态/).waitFor();
    expect(await page.getByText('new-receipt', { exact: true }).count()).toBe(1);
    expect(await inspect.count()).toBe(0);
    expect(await verify.count()).toBe(0);
    const reread = page.getByRole('button', { name: '重新读取任务状态' });
    await expect.poll(() => reread.evaluate(el => document.activeElement === el)).toBe(true);
    await page.evaluate(() => { window.deferred.history(); window.deferred.prepare(); window.deferred.refresh(); });
    await reread.press('Enter');
    await page.waitForFunction(() => window.deferred.refreshNew);
    const otherAction = page.getByRole('button', { name: '其他任务操作' });
    await otherAction.focus();
    await page.evaluate(() => window.deferred.refreshNew());
    await page.getByText(/已保留旧失败并恢复待启动/).waitFor();
    expect(await otherAction.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await page.getByText(/已保留的失败尝试/).count()).toBe(2);
    expect(await page.evaluate(() => window.fixture)).toEqual({
      prepares: [{ handoffId: 'task', expectedPreviewDigest: 'a'.repeat(64), reviewed: true }],
      previews: 3, refreshed: ['task', 'task'], verified: true, holdHistory: false,
    });
  } finally {
    await browser.close();
  }
}, 30_000);
