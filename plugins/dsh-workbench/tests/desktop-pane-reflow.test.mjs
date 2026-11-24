import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('lays out overview detail against desktop pane width and keeps long card and project controls accessible', async () => {
  const client = new URL('../src/client/', import.meta.url);
  const styles = ['workbench.css', 'archive-workspace.css', 'release-center.css', 'CeoControlledPatrolPanel.css', 'interface.css', 'desktop-settings.css', 'card-run-history.css']
    .map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(client), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      import { createFixtureAdapter } from '../preview/fixture.mjs';
      const adapter = createFixtureAdapter();
      const card = await adapter.saveCard({ id: 'desktop-pane-card', title: '合成卡片 ' + 'IntegrationBuild'.repeat(6),
        projectName: 'ReleaseWorkspace'.repeat(7), groupName: 'ReleaseChecklist'.repeat(4),
        description: 'C:/integration/deliveries/'.repeat(9) });
      await adapter.saveMetric({id:'desktop-pane-metric',cardId:card.id,name:'RegressionMetricToken'.repeat(3),
        value:0,unit:'veryLongCompoundUnit',period:'2026-11-24'});
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
    ` }, bundle: true, platform: 'browser', target: 'es2022', format: 'esm', loader: { '.css': 'empty' }, write: false,
    define: { 'process.env.NODE_ENV': '"test"' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  const noHorizontalScroll = async (locator) => {
    expect(await locator.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  };
  const focused = (locator) => expect.poll(() => locator.evaluate(el => el === document.activeElement)).toBe(true);
  try {
    for (const viewport of [{ width: 1040, height: 620 }, { width: 1366, height: 768 }]) {
      const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(4500);
        await page.route('**/*', route => route.abort());
        await page.setContent(`<!doctype html><html lang="zh"><body style="margin:0;display:grid;grid-template-columns:240px minmax(0,1fr)">
          <aside aria-label="桌面宿主侧栏"></aside><div id="root" style="height:100vh;min-width:0"></div></body></html>`);
        await page.addStyleTag({ content: styles });
        await page.addScriptTag({ content: bundle, type: 'module' });
        await page.getByRole('button', { name: '卡片列表', exact: true }).click();
        const overview = page.locator('.overview-content');
        const search = page.getByRole('searchbox', { name: '查找卡片' });
        await search.fill('合成卡片');
        const card = page.getByRole('button', { name: /^合成卡片 IntegrationBuild/u });
        await card.press('Enter');
        const panel = page.getByRole('complementary', { name: '业务卡片详情' });
        const title = panel.getByRole('heading', { name: /^合成卡片 IntegrationBuild/u });
        await focused(title);
        expect(await overview.isVisible()).toBe(viewport.width > 1200);
        expect(await panel.evaluate(el => el.clientWidth)).toBeGreaterThan(viewport.width > 1200 ? 350 : 700);

        await panel.getByRole('button', { name: '编辑卡片资料', exact: true }).press('Enter');
        const editor = page.getByRole('region', { name: '卡片编辑', exact: true });
        await editor.locator('summary').filter({ hasText: /^指标编辑与记录/u }).press('Enter');
        const period = editor.getByRole('textbox', { name: '统计日期 / 期间', exact: true });
        await period.focus();
        expect(await period.evaluate(el => {
          const field = el.getBoundingClientRect();
          const panelRect = el.closest('.detail-panel').getBoundingClientRect();
          const hit = document.elementFromPoint(field.x + field.width / 2, field.y + field.height / 2);
          return hit === el && field.right <= panelRect.right;
        })).toBe(true);
        await noHorizontalScroll(panel);
        await editor.getByRole('button', { name: '取消编辑', exact: true }).press('Enter');
        await panel.getByRole('button', { name: '关闭详情', exact: true }).press('Enter');
        await focused(card);
        expect(await search.inputValue()).toBe('合成卡片');

        await page.getByRole('button', { name: '项目总览', exact: true }).press('Enter');
        const editProject = page.getByRole('button', { name: /^编辑项目记录：ReleaseWorkspace/u });
        await editProject.press('Enter');
        const project = page.getByRole('region', { name: '编辑项目进展', exact: true });
        await noHorizontalScroll(project);
        await noHorizontalScroll(page.locator('.overview-project-list'));
        await focused(project.locator('input[type=date]').first());
        await project.getByRole('button', { name: '取消编辑', exact: true }).press('Enter');
        await focused(editProject);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}, 30_000);
