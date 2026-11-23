import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

const client = new URL('../src/client/', import.meta.url);
const css = ['workbench.css', 'interface.css'].map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');

it('keeps the dense overview wide, preserves keyboard focus across views and retains five dedicated camera actions', async () => {
  const bundle = (await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const adapter = createFixtureAdapter();
    const read = adapter.getWorkspace;
    adapter.getWorkspace = async () => {
      const workspace = await read();
      return { ...workspace, cards: [...workspace.cards, ...Array.from({length: 36}, (_, i) => ({
        ...workspace.cards[0], id: 'dense-card-' + i, title: '合成卡片 ' + i, projectName: '内存项目 ' + (i % 5),
      }))] };
    };
    createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);
  `, resolveDir: fileURLToPath(client), loader: 'jsx' }, bundle: true, platform: 'browser', format: 'iife',
    loader: { '.css': 'empty' }, write: false, define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{width:100%;height:100%;margin:0}</style><div id="root"></div>');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle });
    const tabs = page.getByRole('group', { name: '总览视图', exact: true });
    const camera = page.getByRole('group', { name: '视图与布局', exact: true });
    await camera.waitFor();
    expect(await tabs.getByRole('button').count()).toBe(3);
    expect(await camera.getByRole('button').count()).toBe(5);
    for (const width of [900, 1366, 2560]) {
      await page.setViewportSize({ width, height: 768 });
      const stage = await page.locator('.graph-stage').boundingBox();
      expect(stage.width).toBeGreaterThan(width * 0.88);
      expect(stage.height).toBeGreaterThan(280);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    }
    await camera.getByRole('button', { name: '恢复 100% 缩放' }).press('Enter');
    const currentZoom = () => camera.locator('.graph-zoom-value').textContent();
    expect(await currentZoom()).toBe('100%');
    await camera.getByRole('button', { name: '放大画布' }).press('Enter');
    expect(await currentZoom()).not.toBe('100%');
    for (const label of ['卡片列表', '项目总览', '关系画布']) {
      const target = tabs.getByRole('button', { name: label, exact: true });
      await target.press('Enter');
      expect(await target.getAttribute('aria-pressed')).toBe('true');
      expect(await target.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await camera.isVisible()).toBe(label === '关系画布');
    }
    expect(await page.locator('.overview-command-support details.daily-report').getAttribute('open')).toBeNull();
  } finally { await browser.close(); }
}, 30000);
