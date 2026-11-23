import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('keeps Settings navigation visible and restores the active panel scroll without remounting', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const bundle = await build({
    stdin: { resolveDir: path.resolve(client), loader: 'jsx', contents: `
      import React, { useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import './workbench.css';
      import './interface.css';
      import { AiWorkspacePage } from './WorkspacePages.jsx';
      function Harness() {
        const rememberedSection = useRef('archive');
        const [show, setShow] = useState(true);
        const [maxConcurrent, setMaxConcurrent] = useState(1);
        const [executionLimitDraft, setExecutionLimitDraft] = useState(null);
        window.fixtureSaves ??= [];
        const [archiveRequest, setArchiveRequest] = useState(null);
        return <><button onClick={() => { setArchiveRequest(null); setShow(old => !old); }}>切换主页面</button>
          <button onClick={() => { setArchiveRequest({ key: 1, openSettings: true }); setShow(true); }}>从其他页面打开档案</button>
          <button onClick={() => setMaxConcurrent(3)}>合成外部设置变更</button>
          {show && <AiWorkspacePage adapter={{setExecutionConcurrency: () => {}}} executionSettings={{maxConcurrent}} executionLimitDraft={executionLimitDraft} onExecutionLimitDraftChange={setExecutionLimitDraft}
            onSetExecutionConcurrency={next => { window.fixtureSaves.push(next); setMaxConcurrent(next); }}
            rememberedSection={rememberedSection} archiveOpenRequest={archiveRequest} preview />}</>;
      }
      createRoot(document.getElementById('root')).render(<Harness />);
    ` },
    outfile: 'fixture.js', bundle: true, platform: 'browser', format: 'iife', write: false,
  });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 }, serviceWorkers: 'block' });
    await page.route('**/*', route => route.abort());
    await page.setContent('<main class="workbench"><div id="root" style="height:360px;display:flex"></div></main>');
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.css')).text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });
    const nav = page.getByRole('navigation', { name: '工作台设置页面' });
    const release = nav.getByRole('button', { name: /版本与更新/ });
    const schedule = nav.getByRole('button', { name: /任务调度/ });
    const scroller = page.locator('.desktop-settings-content');
    await release.click();
    await page.getByRole('button', { name: '查看完整更新说明' }).click();
    await page.getByText('安装指引', { exact: true }).click();
    const bounds = await nav.boundingBox();
    const offset = await scroller.evaluate(el => { el.scrollTop = 200; return el.scrollTop; });
    expect(offset).toBeGreaterThan(50);
    expect(await nav.boundingBox()).toEqual(bounds);
    expect(await scroller.evaluate(el => getComputedStyle(el).scrollbarGutter)).toBe('stable');
    await schedule.press('Enter');
    expect(await schedule.getAttribute('aria-pressed')).toBe('true');
    expect(await schedule.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await scroller.evaluate(el => el.scrollTop)).toBe(0);
    const limit = page.getByRole('spinbutton', { name: '最多同时跑几个任务' });
    const save = page.getByRole('button', { name: '保存调度设置' });
    expect(await save.isEnabled()).toBe(false);
    await limit.press('Enter');
    expect(await page.evaluate(() => window.fixtureSaves)).toEqual([]);
    await limit.fill('0');
    expect(await save.isEnabled()).toBe(false);
    await limit.fill('2');
    expect(await save.isEnabled()).toBe(true);
    await limit.press('Enter');
    expect(await page.evaluate(() => window.fixtureSaves)).toEqual([2]);
    expect(await save.isEnabled()).toBe(false);
    await release.press('Enter');
    expect(await release.getAttribute('aria-pressed')).toBe('true');
    expect(await nav.boundingBox()).toEqual(bounds);
    expect(await scroller.evaluate(el => el.scrollTop)).toBe(offset);
    expect(await page.getByRole('button', { name: '标记已读并收起' }).getAttribute('aria-expanded')).toBe('true');
    const mainTab = page.getByRole('button', { name: '切换主页面' });
    await mainTab.click();
    expect(await nav.count()).toBe(0);
    await mainTab.click();
    expect(await release.getAttribute('aria-pressed')).toBe('true');
    expect(await page.getByRole('button', { name: '查看完整更新说明' }).getAttribute('aria-expanded')).toBe('false');
    await mainTab.click();
    await page.getByRole('button', { name: '从其他页面打开档案' }).click();
    expect(await nav.getByRole('button', { name: /协作档案/ }).getAttribute('aria-pressed')).toBe('true');
    await schedule.press('Enter');
    await limit.fill('4');
    await page.getByRole('button', { name: '切换主页面' }).click();
    await page.getByRole('button', { name: '合成外部设置变更' }).click();
    await page.getByRole('button', { name: '切换主页面' }).click();
    expect(await limit.inputValue()).toBe('4');
    await page.getByText('当前已保存：3 个。新上限尚未保存，只保留在当前工作台。').waitFor();
    expect(await page.evaluate(() => window.fixtureSaves)).toEqual([2]);

  } finally { await browser.close(); }
}, 20_000);
