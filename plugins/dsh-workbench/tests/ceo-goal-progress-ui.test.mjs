import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { it } from 'vitest';

it('keeps progress visible after a status check and opens the linked DSH session', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { CeoGoalPlan } from './CeoGoalPlan.jsx';
        const progress = { handoffId: 'planning-task', phase: 'running', agentName: 'CEO Agent', sessionId: 'session-123' };
        const routing = { kind: 'software', projectName: '代码项目' };
        let state = { status: 'working', handoffId: progress.handoffId, progress, routing };
        window.applyPlan = () => { state = { ...state, status: 'applied', businessName: '合成库存项目', receipt: { firstTaskId: 'first-task' } }; };
        const adapter = {
          getCeoGoalPlan: async () => state,
          refreshHandoff: async () => ({}),
          openHandoffSession: async (handoffId) => { window.openedHandoffId = handoffId; },
        };
        createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
          target={{ id: 'target-1', goal: '合成任务' }} agents={[]} busy={false} canRequest={true}
          onDraftChange={() => {}} onApplied={() => {}} />);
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
    const page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: outputFiles[0].text });
    const planning = page.getByRole('region', { name: 'CEO 拟案进度' });
    await planning.getByRole('status').filter({ hasText: '正在执行 · CEO Agent' }).waitFor();
    await page.getByText('CEO 识别为软件开发任务。', { exact: true }).waitFor();
    await planning.getByRole('button', { name: '打开 DSH 会话' }).click();
    await page.waitForFunction(() => window.openedHandoffId === 'planning-task');
    await page.getByRole('button', { name: '核对方案进度' }).click();
    await page.getByRole('status').filter({ hasText: '已核对方案状态 · 仍在处理中' }).waitFor();
    await page.getByText('已核对进度').waitFor();
    await page.evaluate(() => window.applyPlan());
    await page.getByRole('button', { name: '核对方案进度' }).click();
    await page.getByText('业务归属 · 合成库存项目', { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});
