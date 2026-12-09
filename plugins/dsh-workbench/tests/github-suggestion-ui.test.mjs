import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('keeps the editable suggestion tied to the displayed repository and observations', async () => {
  const bundle = await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { GitHubProjectObservations } from './GitHubProjectObservations.jsx';
      let name = 'original', refresh = 0;
      window.submissions = [];
      window.nextName = name;
      const adapter = {
        getGitHubProjectBinding: async () => ({ binding_id: 'synthetic-binding', repository_owner: 'synthetic',
          repository_name: name, status: 'active', traffic_permission: 0 }),
        getGitHubProjectObservations: async () => ({
          bindingId: 'synthetic-binding', repository: 'synthetic/' + name, moduleVersion: 2,
          metrics: {
            releases: { id: 'release-' + refresh, capturedAt: '2026-12-09T07:0' + refresh + ':00.000Z',
              data: [{ id: refresh + 1, title: '合成发行 ' + refresh, tag: 'v0.1.' + refresh, url: 'https://example.invalid/synthetic', assets: [] }] },
            traffic: { id: 'revoked-traffic', capturedAt: '2026-12-09T06:00:00.000Z',
              data: { window: '2026-12-01', viewCount: 19, cloneCount: 3 } },
          },
        }),
        listGitHubProjectSources: async () => [],
        listGitHubProjectHistory: async () => [],
        refreshGitHubProject: async () => { refresh++; name = window.nextName; },
      };
      createRoot(document.getElementById('root')).render(<GitHubProjectObservations adapter={adapter} projectId="original-card"
        cardId="original-card" onOpenSuggestionHandoff={(goal, source) => { window.submissions.push({goal,source}); return true; }} />);
    ` },
    bundle: true, write: false,
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(10000);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh-CN"><body><main id="root"></main></body></html>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByText('合成发行 0 · v0.1.0').waitFor();
    await page.getByText('根据观察拟一条交办建议', { exact: true }).click();
    const body = page.getByRole('textbox', { name: '建议与依据' });
    await expect.poll(() => body.inputValue(), { timeout: 10000 }).toContain('引用依据和一项可执行的下一步');
    const prefilled = await body.inputValue();
    expect(prefilled).toContain('v0.1.0');
    expect(prefilled).not.toContain('流量窗口');
    await body.fill(prefilled + '\n补充核对发布日期。');
    const refresh = page.getByRole('button', { name: '刷新数据', exact: true });
    await refresh.press('Enter');
    await page.getByText('合成发行 1 · v0.1.1').waitFor();
    const open = page.getByRole('button', { name: '打开项目交办', exact: true });
    await expect.poll(() => open.isEnabled(), { timeout: 10000 }).toBe(true);
    await open.press('Enter');
    const [first] = await page.evaluate(() => window.submissions);
    expect(first.source).toEqual({ repository: 'synthetic/original', observationIds: ['release-0'] });
    expect(first.goal).toContain('2026-12-09T07:00:00.000Z');
    expect(first.goal).not.toContain('2026-12-09T07:01:00.000Z');
    expect(first.goal).toContain('补充核对发布日期。');
    await page.evaluate(() => { window.nextName = 'changed'; });
    await refresh.press('Enter');
    await page.getByText('仓库或数据权限已变化，请重新核对建议依据。').waitFor();
    expect(await open.isEnabled()).toBe(false);
    const reseed = page.getByRole('button', { name: '按当前数据拟建议' });
    await expect.poll(() => reseed.isEnabled(), { timeout: 10000 }).toBe(true);
    await reseed.press('Enter');
    await expect.poll(() => open.isEnabled(), { timeout: 10000 }).toBe(true);
    await open.press('Enter');
    const submissions = await page.evaluate(() => window.submissions);
    expect(submissions[1].source).toEqual({ repository: 'synthetic/changed', observationIds: ['release-2'] });
  } finally {
    await browser.close();
  }
});
