import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('shows one verified DSH entry on a completed child and none without a session', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { Workbench } from './Workbench.jsx';
        import { createFixtureAdapter } from '../preview/fixture.mjs';
        (async () => {
          const fixture = createFixtureAdapter();
          const base = await fixture.getWorkspace();
          const child = { ...base.handoffs.find(item => item.execution?.status === 'completed'), id: 'completed-child',
            parentHandoffId: 'workflow-root', goal: '合成已完成的工作流子任务',
            execution: { status: 'completed', sessionId: 'fixture-verified-session', requestId: 'fixture-request',
              sessionKind: 'native', result: { summary: '合成子任务已完成' } } };
          const withoutSession = { ...child, id: 'completed-without-session', goal: '没有正式会话的已完成任务',
            execution: { ...child.execution, sessionId: null } };
          const workspace = { ...base, handoffs: [child, withoutSession] };
          window.openedHandoffs = [];
          const adapter = { ...fixture,
            async getWorkspace() { return structuredClone(workspace); },
            async openHandoffSession(handoffId) { window.openedHandoffs.push(handoffId); },
          };
          createRoot(document.getElementById('root')).render(React.createElement(Workbench, { adapter, preview: true }));
        })();
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.setContent('<!doctype html><html lang="zh"><body><main id="root"></main></body></html>');
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).click();
    await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /全部任务/u }).click();
    const list = page.getByRole('region', { name: '任务筛选结果' });
    await list.getByRole('button', { name: /合成已完成的工作流子任务/u }).click();
    const history = page.getByRole('region', { name: '交办执行历史' });
    const primary = history.locator('.current-task-record .task-session-entry');
    await primary.getByRole('button', { name: '打开 DSH 会话' }).waitFor();
    expect(await history.locator('.current-task-record .task-session-entry').count()).toBe(1);
    await primary.getByRole('button', { name: '打开 DSH 会话' }).click();
    await page.waitForFunction(() => window.openedHandoffs.includes('completed-child'));
    await page.getByRole('button', { name: '返回待办' }).click();
    await list.getByRole('button', { name: /没有正式会话的已完成任务/u }).click();
    expect(await page.locator('.current-task-record .task-session-entry').count()).toBe(0);
    expect(await page.getByRole('button', { name: '打开 DSH 会话' }).count()).toBe(0);
  } finally {
    await browser.close();
  }
});
