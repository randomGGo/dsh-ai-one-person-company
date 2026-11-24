import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('filters a bounded local task snapshot and keeps detailed timing accessible in a desktop split window', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = await build({
    stdin: { resolveDir: client, loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import './workbench.css';
      import './interface.css';
      import './desktop-settings.css';
      import { MobileSharingPreview } from './MobileSharingPreview.jsx';
      const tasks = Array.from({ length: 100 }, (_, index) => ({
        agentName: index === 98 ? '合成检索 Agent Alpha' : '合成核对 Agent',
        cardTitle: '合成业务卡片 ' + String(index + 1).padStart(3, '0') + ' · ' + '项目长名称'.repeat(14),
        status: index % 3 === 2 ? 'failed' : index % 3 === 1 ? 'completed' : 'running',
        elapsedMilliseconds: index * 1000,
        sourceTimes: { createdAt: '2026-11-24T08:00:00.000Z' },
        usage: index === 98 ? { source: 'openai-compatible-local', inputTokens: 15, outputTokens: 0, totalTokens: 15 } : null,
      }));
      window.snapshotReads = 0;
      const adapter = {
        getMobileSharingPreview: async () => {
          window.snapshotReads++;
          return { mode: 'local-preview-only', coverage: { limit: 100, hasMore: true },
            snapshot: { schemaVersion: 1, asOf: '2026-11-24T09:30:00.000Z', asOfBasis: 'host-workspace-read', tasks } };
        },
      };
      createRoot(document.getElementById('root')).render(<MobileSharingPreview adapter={adapter} />);
    ` },
    outfile: 'fixture.js', bundle: true, platform: 'browser', write: false,
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1040, height: 680 }, timezoneId: 'Asia/Hong_Kong', locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(3500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><meta charset="UTF-8"><body><main class="workbench"><section class="desktop-settings"><div id="root" class="desktop-settings-panel"></div></section></main></body></html>');
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.css')).text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });
    const region = page.getByRole('region', { name: '本机任务快照' });
    await region.getByRole('button', { name: '读取本机快照', exact: true }).press('Enter');
    await region.getByText('本机任务快照已读取。', { exact: true }).waitFor();
    const list = region.getByRole('list', { name: '快照任务' });
    const rows = list.getByRole('listitem');
    expect(await rows.count()).toBe(100);
    const search = region.getByRole('searchbox', { name: '搜索快照任务' });
    const status = region.getByLabel('筛选任务状态', { exact: true });
    expect(await region.getByText(/只在本次读取/).isVisible()).toBe(true);
    expect(await region.locator('time[datetime="2026-11-24T09:30:00.000Z"]').textContent()).toContain('17:30');
    await search.fill('alpha');
    await region.getByRole('status').filter({ hasText: '匹配 1 项' }).waitFor();
    expect(await rows.count()).toBe(1);
    expect(await rows.getByRole('heading', { name: /^合成业务卡片 099/ }).isVisible()).toBe(true);
    await status.selectOption('completed');
    await region.getByText('本次快照没有匹配的任务。', { exact: true }).waitFor();
    expect(await rows.count()).toBe(0);
    await status.selectOption('failed');
    await region.getByRole('status').filter({ hasText: '匹配 1 项' }).waitFor();
    const details = rows.locator('summary');
    await details.press('Enter');
    await rows.locator('details[open]').getByText(/输入 15 · 输出 0 · 总计 15/).waitFor();
    expect(await rows.locator('time[datetime="2026-11-24T08:00:00.000Z"]').textContent()).toContain('16:00');
    await region.getByRole('button', { name: '清除筛选', exact: true }).press('Enter');
    await search.and(page.locator(':focus')).waitFor();
    expect(await rows.count()).toBe(100);
    expect(await page.evaluate(() => window.snapshotReads)).toBe(1);
    expect(await region.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  } finally {
    await browser.close();
  }
}, 15_000);
