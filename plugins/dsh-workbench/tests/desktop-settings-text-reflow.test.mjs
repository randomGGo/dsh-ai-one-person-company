import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('keeps desktop settings labels, a long archive path and release controls usable at double text size', async () => {
  const client = new URL('../src/client/', import.meta.url);
  const styles = ['workbench.css', 'archive-workspace.css', 'release-center.css', 'interface.css', 'desktop-settings.css']
    .map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(client), loader: 'jsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      import { createFixtureAdapter } from '../preview/fixture.mjs';
      const fixture = createFixtureAdapter();
      const root = 'C:/SyntheticArchive/' + 'LongProjectDirectoryName'.repeat(10);
      const adapter = { ...fixture,
        getWorkspace: async () => ({ ...await fixture.getWorkspace(), archiveWorkspaceCapability: true }),
        getArchiveLocation: async () => ({ root: null, defaultLocation: root }),
        getArchiveOverview: async () => ({ suggestedLocation: root, sections: [] }),
        getUpdateState: async () => ({ channel: 'stable', currentVersion: '0.1.1', operationStatus: 'idle' }),
        refreshUpdateMetadata: async () => ({ status: 'idle' }),
      };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
    ` }, bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
    define: { 'process.env.NODE_ENV': '"test"' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  const scaleText = async (page) => page.evaluate(() => {
    const nodes = [...document.querySelectorAll('.workbench,.workbench *')].filter(node => node instanceof HTMLElement);
    for (const node of nodes) if (node.hasAttribute('data-test-scaled')) node.style.removeProperty('font-size');
    const sizes = nodes.map(node => parseFloat(getComputedStyle(node).fontSize));
    nodes.forEach((node, index) => {
      node.setAttribute('data-test-scaled', '');
      node.style.setProperty('font-size', `${sizes[index] * 2}px`, 'important');
    });
  });
  try {
    for (const viewport of [{ width: 1040, height: 540 }, { width: 1366, height: 768 }]) {
      const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        await page.route('**/*', route => route.abort());
        await page.setContent(`<!doctype html><html lang="zh"><body style="margin:0;display:grid;grid-template-columns:240px minmax(0,1fr)">
          <aside aria-label="DSH 桌面侧栏"></aside><div id="root" style="height:100vh;min-width:0"></div></body></html>`);
        await page.addStyleTag({ content: styles });
        await page.addScriptTag({ content: bundle });
        await page.getByRole('button', { name: '工作台设置', exact: true }).press('Enter');
        const rail = page.locator('.desktop-settings-content');
        const tabs = page.getByRole('navigation', { name: '工作台设置页面' });
        const archivePath = rail.getByText(/^默认文档位置：C:\/SyntheticArchive\//u);
        await archivePath.waitFor();
        await page.emulateMedia({ forcedColors: 'active' });
        await tabs.getByRole('button', { name: /^版本与更新/u }).press('Enter');
        expect(await tabs.getByRole('button').evaluateAll(buttons => buttons.map(el => getComputedStyle(el).borderBlockEndWidth)))
          .toEqual(['2px', '2px', '2px', '3px']);
        await tabs.getByRole('button', { name: /^协作档案/u }).press('Enter');
        await page.emulateMedia({ forcedColors: 'none' });
        await scaleText(page);
        expect(await tabs.locator('button').evaluateAll(buttons => buttons.every(button =>
          [...button.children].every(child => parseFloat(getComputedStyle(child).lineHeight) >= parseFloat(getComputedStyle(child).fontSize))
        ))).toBe(true);
        expect(await archivePath.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        expect(await rail.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        expect(await rail.evaluate(el => getComputedStyle(el).overflowY)).toBe(viewport.height <= 600 ? 'visible' : 'auto');

        const archiveInput = rail.getByRole('textbox', { name: '档案目录', exact: true });
        await archiveInput.focus();
        const focusVisible = (el) => {
          const box = el.getBoundingClientRect();
          const target = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
          return el === document.activeElement && el.contains(target);
        };
        expect(await archiveInput.evaluate(focusVisible)).toBe(true);
        await tabs.getByRole('button', { name: /^版本与更新/u }).press('Enter');
        await rail.getByText('高级选项与诊断', { exact: true }).press('Enter');
        const channel = rail.getByRole('combobox', { name: '更新渠道', exact: true });
        await channel.waitFor();
        await scaleText(page);
        await channel.focus();
        expect(await channel.evaluate(focusVisible)).toBe(true);
        expect(await channel.evaluate(el => {
          const style = getComputedStyle(el);
          const canvas = document.createElement('canvas').getContext('2d');
          canvas.font = `${style.fontSize} ${style.fontFamily}`;
          const textWidth = canvas.measureText(el.selectedOptions[0].textContent).width;
          return el.clientWidth >= textWidth + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 18;
        })).toBe(true);
        expect(await rail.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}, 30_000);
