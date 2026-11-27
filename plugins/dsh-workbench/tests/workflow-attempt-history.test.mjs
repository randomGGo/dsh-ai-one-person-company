import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { workflowAttemptHistory } from '../src/client/workflow-attempt-history.mjs';

const prior = { attempt: 1, status: 'rework', childHandoffId: 'a', result: { summary: '合成旧交付' } };
const latest = { attempt: 2, status: 'accepted', childHandoffId: 'b', result: { summary: '合成新交付' } };
const stage = { id: 'stage', title: '同一个标题', attempt: 2, attempts: [prior, latest] };
const workflow = { handoffId: 'parent-a', steps: [stage] };

it('reads only a uniquely identified stage ledger; never groups independent tasks or conflicting records', () => {
  expect(workflowAttemptHistory(workflow, 'parent-a', 'stage')?.selected).toBe(latest);
  expect(workflowAttemptHistory(workflow, 'parent-a', 'stage', 1)?.selected).toBe(prior);
  expect(workflowAttemptHistory(workflow, 'parent-a', 'stage', 99)?.selected).toBe(latest);
  expect(workflowAttemptHistory(workflow, 'parent-b', 'stage', 1)).toBeNull();
  expect(workflowAttemptHistory(workflow, 'parent-a', 'other-stage', 1)).toBeNull();
  expect(workflowAttemptHistory({ ...workflow, steps: [stage, stage] }, 'parent-a', 'stage')).toBeNull();
  expect(workflowAttemptHistory({ ...workflow, steps: [{ ...stage, attempts: [prior, prior] }] }, 'parent-a', 'stage')).toBeNull();
  expect(workflowAttemptHistory({ ...workflow, steps: [{ ...stage, attempts: [prior] }] }, 'parent-a', 'stage')).toBeNull();
  expect(workflowAttemptHistory({ ...workflow, steps: [{ ...stage, attempt: 3 }] }, 'parent-a', 'stage')).toBeNull();
});

it('shows latest first and switches earlier evidence by keyboard without navigation or action', async () => {
  const bundle = (await build({ stdin: {
    contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { WorkflowAttemptHistory } from './GoalWorkflowPanel.jsx';
      const record = ${JSON.stringify(workflow)};
      const noopRead = () => { window.readCalls += 1; };
      window.readCalls = 0;
      createRoot(document.getElementById('root')).render(<WorkflowAttemptHistory workflow={record} handoffId="parent-a"
        step={record.steps[0]} handoffs={[{id:'a', goal:'同一个标题', cardId:'same'}, {id:'b', goal:'同一个标题', cardId:'same'},
         {id:'independent', goal:'同一个标题', cardId:'same', result:{summary:'无关同卡任务'}}]} statusText={s => s}
        inspectAttemptFile={noopRead} onViewHandoff={noopRead} />);
    `,
    resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx',
  }, bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, write: false,
  define: { 'process.env.NODE_ENV': '"test"', '__WORKBENCH_BUILT_AT__': 'undefined' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><div id="root"></div>');
    await page.addScriptTag({ content: bundle });
    await page.getByText('派发与返工历史（2 次）').press('Enter');
    const select = page.getByLabel('查看执行尝试（只读）');
    expect(await select.locator('option').count()).toBe(2);
    expect(await select.inputValue()).toBe('');
    const latestResult = page.getByText('交付结果 · 合成新交付', { exact: true });
    const priorResult = page.getByText('交付结果 · 合成旧交付', { exact: true });
    expect(await latestResult.isVisible()).toBe(true);
    expect(await priorResult.count()).toBe(0);
    await select.press('ArrowDown');
    expect(await select.inputValue()).toBe('1');
    expect(await priorResult.isVisible()).toBe(true);
    expect(await latestResult.count()).toBe(0);
    expect(await page.getByText('无关同卡任务').count()).toBe(0);
    expect(await page.getByRole('button', { name: /重跑|派发|批准|验收/ }).count()).toBe(0);
    expect(await page.evaluate(() => window.readCalls)).toBe(0);
  } finally { await browser.close(); }
}, 15000);
