import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('keeps read feedback beside its template action and restores focus only when focus was lost', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { AgentTemplateCatalog } from './AgentTemplateCatalog.jsx';
      const profile = { name: '合成模板', description: '测试说明', instructions: '测试指令', deliverables: '测试交付', skills: [] };
      const item = { templateId: 'local:synthetic', version: 1, digest: 'a'.repeat(64), name: profile.name,
        description: profile.description, source: { kind: 'local' } };
      const pending = {};
      window.apiCalls = [];
      window.hold = key => new Promise(resolve => { pending[key] = resolve; });
      window.resolveHeld = (key, value) => pending[key]?.(value);
      window.readMode = '';
      const api = {
        listAgentTemplates: ({ afterId }) => {
          window.apiCalls.push(['list', afterId]);
          if (window.readMode === 'list' && !afterId) return window.hold('list');
          if (window.readMode === 'more' && afterId) return window.hold('more');
          return Promise.resolve({ items: [item], nextAfterId: 'next' });
        },
        previewAgentTemplate: input => {
          window.apiCalls.push(['preview', input.version]);
          if (window.readMode === 'preview') return window.hold('preview');
          return Promise.resolve({ ...item, preset: { profile } });
        },
        listAgentTemplateVersions: input => {
          window.apiCalls.push(['versions', input.beforeVersion ?? null]);
          if (window.readMode === 'versions') return window.hold('versions');
          return Promise.resolve({ items: [{ ...item, version: 1 }], nextBeforeVersion: null });
        },
        registerAgentTemplate: async () => ({ templateId: 'local:synthetic', version: 1 }),
      };
      createRoot(document.getElementById('root')).render(React.createElement(AgentTemplateCatalog, { api, profile,
        busy: false, onBusyChange() {}, onPreview() {} }));
    ` }, define: { 'process.env.NODE_ENV': '"test"' }, bundle: true, platform: 'browser', format: 'iife',
    loader: { '.css': 'empty' }, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4000);
    await page.clock.install();
    await page.route('**/*', route => route.abort());
    await page.setContent('<html lang="zh"><body><button id="other">其他操作</button><main id="root"></main></body></html>');
    await page.addScriptTag({ content: bundle });
    const catalog = page.getByRole('group', { name: 'Agent 模板目录', exact: true });
    await catalog.getByText('从模板创建 Agent', { exact: true }).press('Enter');
    await catalog.getByRole('button', { name: '预览模板：合成模板', exact: true }).waitFor();
    const refresh = catalog.getByRole('button', { name: '刷新模板列表', exact: true });

    await page.evaluate(() => { window.readMode = 'list'; });
    await refresh.focus();
    await refresh.press('Enter');
    await page.getByRole('status').filter({ hasText: '正在处理模板，请稍候…' }).waitFor();
    await page.clock.runFor(15_001);
    const directoryError = catalog.getByRole('alert').filter({ hasText: '读取模板超过 15 秒' });
    await directoryError.waitFor();
    expect(await directoryError.evaluate(el => Boolean(el.closest('form.agent-template-search')))).toBe(false);
    expect(await catalog.getByRole('button', { name: '预览模板：合成模板', exact: true }).isVisible()).toBe(true);
    expect(await refresh.evaluate(el => el === document.activeElement)).toBe(true);
    await page.evaluate(() => window.resolveHeld('list', { items: [], nextAfterId: null }));

    await page.evaluate(() => { window.readMode = 'preview'; });
    const preview = catalog.getByRole('button', { name: '预览模板：合成模板', exact: true });
    await preview.press('Enter');
    await page.getByRole('status').getByText('正在处理模板，请稍候…', { exact: true }).waitFor();
    await page.clock.runFor(15_001);
    const templateRow = catalog.locator('.agent-template-result').filter({ hasText: '合成模板' });
    await templateRow.getByRole('alert').filter({ hasText: '读取模板预览超过 15 秒' }).waitFor();
    expect(await preview.evaluate(el => el === document.activeElement)).toBe(true);
    await page.evaluate(() => window.resolveHeld('preview', { templateId: 'local:synthetic', version: 1, digest: 'a'.repeat(64),
      source: { kind: 'local' }, preset: { profile: { name: '迟到结果' } } }));

    await page.evaluate(() => { window.readMode = 'versions'; });
    const versions = templateRow.getByRole('button', { name: '版本记录：合成模板', exact: true });
    await versions.press('Enter');
    await page.getByRole('status').getByText('正在处理模板，请稍候…', { exact: true }).waitFor();
    await page.clock.runFor(15_001);
    await templateRow.getByRole('alert').filter({ hasText: '读取模板版本记录超过 15 秒' }).waitFor();
    expect(await versions.evaluate(el => el === document.activeElement)).toBe(true);
    await page.evaluate(() => window.resolveHeld('versions', { items: [], nextBeforeVersion: null }));

    await page.evaluate(() => { window.readMode = 'more'; });
    const more = catalog.getByRole('button', { name: '加载更多模板', exact: true });
    await more.press('Enter');
    await page.getByRole('status').getByText('正在处理模板，请稍候…', { exact: true }).waitFor();
    await page.clock.runFor(15_001);
    await catalog.getByRole('alert').filter({ hasText: '读取模板超过 15 秒' }).waitFor();
    expect(await more.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await more.evaluate(el => Boolean(el.nextElementSibling?.textContent.includes('读取模板超过 15 秒')))).toBe(true);
    await page.evaluate(() => window.resolveHeld('more', { items: [], nextAfterId: null }));

    await page.evaluate(() => { window.readMode = ''; });
    await versions.press('Enter');
    await templateRow.getByRole('button', { name: '预览 v1：合成模板', exact: true }).waitFor();
    await catalog.locator('.agent-template-save > summary').press('Enter');
    const save = catalog.getByRole('button', { name: '保存到模板库', exact: true });
    await catalog.getByPlaceholder('例如 software-review').fill('synthetic');
    await save.press('Enter');
    const saveRegion = catalog.locator('.agent-template-save fieldset');
    await saveRegion.getByRole('status').getByText('已保存 local:synthetic v1', { exact: false }).waitFor();
    expect(await catalog.getByRole('status').count()).toBe(1);
    expect(await saveRegion.getByRole('status').evaluate(el => el === el.closest('fieldset')?.querySelector('[role="status"]'))).toBe(true);

    await page.evaluate(() => { window.readMode = 'preview'; });
    const retryPreview = catalog.getByRole('button', { name: '预览模板：合成模板', exact: true });
    await retryPreview.press('Enter');
    await page.getByRole('status').getByText('正在处理模板，请稍候…', { exact: true }).waitFor();
    await page.getByRole('button', { name: '其他操作', exact: true }).press('Enter');
    await page.clock.runFor(15_001);
    await templateRow.getByRole('alert').filter({ hasText: '读取模板预览超过 15 秒' }).waitFor();
    expect(await page.getByRole('button', { name: '其他操作', exact: true }).evaluate(el => el === document.activeElement)).toBe(true);
  } finally {
    await browser.close();
  }
}, 30_000);
