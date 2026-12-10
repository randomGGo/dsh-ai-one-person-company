import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ArchiveBatchPanel } from '../src/client/ArchiveBatchPanel.jsx';

describe('archive batch panel', () => {
  it('starts collapsed and does not read archive receipts until opened', () => {
    const adapter = { getArchiveBatchState: vi.fn() };
    const html = renderToStaticMarkup(React.createElement(ArchiveBatchPanel, { adapter, bindingId: 'sample-binding' }));
    expect(html).toContain('旧档批量迁移与多文件写回');
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(adapter.getArchiveBatchState).not.toHaveBeenCalled();
  });

  it('does not render for an unbound archive', () => {
    const html = renderToStaticMarkup(React.createElement(ArchiveBatchPanel, { adapter: {}, bindingId: null }));
    expect(html).toBe('');
  });
});

it('requires a fresh archive recovery preview before retrying the same batch', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { ArchiveBatchPanel } from './ArchiveBatchPanel.jsx';
      const batch = { id: 'sample-batch', status: 'applied', createdAt: '2026-12-10T02:00:00Z', steps: [] };
      let previewCount = 0;
      window.recoveryRequests = [];
      const adapter = {
        getArchiveBatchState: async bindingId => ({ bindingId, available: true, batches: [batch] }),
        previewArchiveBatchRecovery: async ({ bindingId, batchId }) => ({
          bindingId, batchId, digest: String(++previewCount).repeat(64), canRecover: true, hasConflicts: false,
          steps: [{ kind: 'write', targetPath: '项目/状态.md', status: 'ready', before: '合成新内容', after: '合成原文', excerptOnly: true }],
        }),
        recoverArchiveBatch: async input => {
          window.recoveryRequests.push(input);
          if (window.recoveryRequests.length === 1) throw new Error('archive-batch-preview-stale');
          return { status: 'restored' };
        },
      };
      createRoot(document.getElementById('root')).render(<ArchiveBatchPanel adapter={adapter} bindingId="sample-binding" />);
    ` },
    bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.route('**/*', route => route.abort());
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle });
    await page.getByText('旧档批量迁移与多文件写回', { exact: true }).click();
    const preview = page.getByRole('button', { name: '恢复前预览', exact: true });
    const confirm = page.getByRole('button', { name: '确认并执行恢复', exact: true });
    const region = page.getByRole('region', { name: '撤销与恢复预览', exact: true });
    await preview.click();
    await region.getByText('项目/状态.md', { exact: true }).waitFor();
    expect(await page.evaluate(() => window.recoveryRequests)).toEqual([]);
    await confirm.click();
    await page.getByText(/请重新预览恢复内容/).waitFor();
    expect(await confirm.count()).toBe(0);
    await preview.click();
    await confirm.click();
    await page.getByText(/恢复回执：已恢复/).waitFor();
    expect(await page.evaluate(() => window.recoveryRequests)).toEqual(['1', '2'].map(digit =>
      ({ bindingId: 'sample-binding', batchId: 'sample-batch', digest: digit.repeat(64) })));
  } finally {
    await browser.close();
  }
}, 12_000);
