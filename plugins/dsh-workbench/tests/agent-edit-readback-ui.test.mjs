import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

const client = new URL('../src/client/', import.meta.url);
const styles = ['workbench.css', 'interface.css'].map(file => readFileSync(new URL(file, client), 'utf8')).join('\n');
const source = [
  "import React from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import { Workbench } from './Workbench.jsx';",
  "import { createFixtureAdapter } from '../preview/fixture.mjs';",
  "const adapter = createFixtureAdapter();",
  "const read = adapter.getWorkspace;",
  "const save = adapter.updateAgent;",
  "let previous;",
  "window.editWrites = [];",
  "adapter.getWorkspace = async () => {",
  "  if (window.agentRead === 'offline') throw new Error('fixture read unavailable');",
  "  if (window.agentRead === 'before') return previous;",
  "  if (window.agentRead === 'permission-mismatch') {",
  "    const result = await read();",
  "    const agent = result.agents.find(item => item.id === window.editWrites[0]);",
  "    agent.archiveGrants = [{ path: 'fixture-other-directory', archiveBindingId: 'fixture-binding', operations: ['read'] }];",
  "    return result;",
  "  }",
  "  return read();",
  "};",
  "adapter.updateAgent = async input => {",
  "  window.editWrites.push(input.id);",
  "  previous = await read();",
  "  const result = await save(input);",
  "  return new Promise(resolve => { window.finishEditReply = () => resolve(result); });",
  "};",
  "createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview />);",
].join('\n');

it('keeps an Agent draft until the current configuration confirms a delayed edit', async () => {
  const bundle = (await build({ stdin: { contents: source, resolveDir: fileURLToPath(client), loader: 'jsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 640 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(2500);
    await page.route('**/*', route => route.abort());
    await page.clock.install();
    await page.setContent('<!doctype html><html lang="zh"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div>');
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: bundle });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: 'Agent 设置' }).press('Enter');
    const edit = page.getByRole('button', { name: '编辑成员：资料整理员' });
    await edit.press('Enter');
    const form = page.locator('.agent-management-editor');
    const name = form.getByRole('textbox', { name: '名称', exact: true });
    await name.fill('资料整理员 合成更新');
    const submit = form.getByRole('button', { name: '保存', exact: true });
    await submit.press('Enter');
    await page.waitForFunction(() => typeof window.finishEditReply === 'function');
    await page.clock.fastForward(15_100);
    const verify = form.getByRole('button', { name: '核对保存结果', exact: true });
    await verify.waitFor();
    await expect.poll(() => verify.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await submit.isDisabled()).toBe(true);
    expect(await name.inputValue()).toBe('资料整理员 合成更新');
    await page.getByRole('button', { name: '编辑成员：内容观察员' }).press('Enter');
    await page.getByText('请先核对当前 Agent 的保存结果。', { exact: true }).waitFor();
    expect(await name.inputValue()).toBe('资料整理员 合成更新');

    await page.evaluate(() => { window.agentRead = 'offline'; });
    await verify.press('Enter');
    await form.getByText('暂时无法读取该 Agent 的当前配置。可在原处重试。', { exact: true }).waitFor();
    expect(await verify.evaluate(el => el === document.activeElement)).toBe(true);

    await page.evaluate(() => { window.agentRead = 'before'; });
    await verify.press('Enter');
    await form.getByText('当前配置与提交内容仍有差异。已保留草稿，可继续核对。', { exact: true }).waitFor();
    expect(await submit.isDisabled()).toBe(true);
    expect(await name.inputValue()).toBe('资料整理员 合成更新');

    await page.evaluate(() => { window.agentRead = 'permission-mismatch'; });
    await verify.press('Enter');
    await form.getByText('当前配置与提交内容仍有差异。已保留草稿，可继续核对。', { exact: true }).waitFor();
    expect(await submit.isDisabled()).toBe(true);

    await page.evaluate(() => { window.agentRead = undefined; });
    await verify.press('Enter');
    const updated = page.getByRole('button', { name: '编辑成员：资料整理员 合成更新' });
    await updated.waitFor();
    await expect.poll(() => updated.evaluate(el => el === document.activeElement)).toBe(true);
    await page.evaluate(() => window.finishEditReply());
    expect(await form.count()).toBe(0);
    expect(await page.evaluate(() => window.editWrites.length)).toBe(1);
  } finally { await browser.close(); }
}, 20_000);
