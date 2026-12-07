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
          const root = { ...child, id: 'parallel-root', parentHandoffId: null, goal: '首步待终验而次步仍在进行的交办',
            execution: { status: 'pending' } };
          const firstReview = { ...child, id: 'first-review', parentHandoffId: root.id, goal: '首步交付的复核',
            execution: { ...child.execution, sessionId: 'first-review-session' } };
          const secondReview = { ...firstReview, id: 'second-review', goal: '次步交付的复核',
            execution: { ...firstReview.execution, status: 'failed', sessionId: 'second-review-session', result: null } };
          const workspace = { ...base, goalWorkflowCapability: true, handoffs: [child, withoutSession, root, firstReview, secondReview],
            pendingDeliveryAcceptances: [{ handoffId: root.id, stepId: 'first', stepTitle: '首步交付', attempt: 1 }],
            activeWorkflowSteps: [{ handoffId: root.id, stepId: 'second', title: '次步交付', status: 'submitted', attempt: 1,
              reviewProgress: { status: 'failed', resultMissing: true, reviewRound: 2 } }],
            workflowTaskRelations: [
              { handoffId: firstReview.id, parentHandoffId: root.id, stepId: 'first', role: 'reviewer', attempt: 1, reviewRound: 1 },
              { handoffId: secondReview.id, parentHandoffId: root.id, stepId: 'second', role: 'reviewer', attempt: 1, reviewRound: 2 },
            ],
          };
          window.openedHandoffs = [];
          const adapter = { ...fixture,
            async getWorkspace() { return structuredClone(workspace); },
            async getGoalWorkflow() { return null; },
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
    page.setDefaultTimeout(8000);
    await page.setContent('<!doctype html><html lang="zh"><body><main id="root"></main></body></html>');
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).click();
    await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /全部任务/u }).click();
    const list = page.getByRole('region', { name: '任务筛选结果' });
    await list.getByRole('button', { name: /合成已完成的工作流子任务/u }).click();
    const progress = page.getByRole('region', { name: '当前任务进展' });
    const primary = progress.locator('.task-session-entry');
    await primary.getByRole('button', { name: '打开 DSH 会话' }).waitFor();
    expect(await primary.count()).toBe(1);
    await primary.getByRole('button', { name: '打开 DSH 会话' }).click();
    await page.waitForFunction(() => window.openedHandoffs.includes('completed-child'));
    await page.getByRole('button', { name: '返回待办' }).click();
    await list.getByRole('button', { name: /没有正式会话的已完成任务/u }).click();
    expect(await primary.count()).toBe(0);
    expect(await page.getByRole('button', { name: '打开 DSH 会话' }).count()).toBe(0);
    await page.getByRole('button', { name: '返回待办' }).click();
    await list.getByRole('button', { name: /首步待终验而次步仍在进行的交办/u }).click();
    await progress.getByText('复核回合已结束，未收到复核结论', { exact: true }).waitFor();
    expect(await progress.getByRole('button', { name: '查看成果并验收', exact: true }).isVisible()).toBe(true);
    const earlier = progress.getByRole('button', { name: '首步交付 · 打开复核 DSH 会话', exact: true });
    const current = progress.getByRole('button', { name: '次步交付 · 打开复核 DSH 会话', exact: true });
    expect(await earlier.count()).toBe(1);
    await current.click();
    await page.waitForFunction(() => window.openedHandoffs.at(-1) === 'second-review');
  } finally {
    await browser.close();
  }
}, 12000);
