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
            snapshot: { ...child.snapshot, agent: { ...child.snapshot.agent, name: '合成协调人' } },
            execution: { status: 'pending' } };
          const firstReview = { ...child, id: 'first-review', parentHandoffId: root.id, goal: '首步交付的复核',
            snapshot: { ...child.snapshot, agent: { ...child.snapshot.agent, name: '合成独立审核员' } },
            execution: { ...child.execution, sessionId: 'first-review-session' } };
          const executor = { ...child, id: 'second-executor', parentHandoffId: root.id, goal: '次步交付的执行',
            snapshot: { ...child.snapshot, agent: { ...child.snapshot.agent, name: '合成视频执行人' } },
            execution: { ...child.execution, sessionId: 'second-execution-session' } };
          const secondReview = { ...firstReview, id: 'second-review', goal: '次步交付的复核',
            execution: { ...firstReview.execution, status: 'failed', sessionId: 'second-review-session', result: null } };
          const workspace = { ...base, goalWorkflowCapability: true, handoffs: [child, withoutSession, root, firstReview, secondReview, executor],
            pendingDeliveryAcceptances: [{ handoffId: root.id, stepId: 'first', stepTitle: '首步交付', attempt: 1 }],
            activeWorkflowSteps: [{ handoffId: root.id, stepId: 'second', title: '次步交付', status: 'submitted', attempt: 1,
              reviewProgress: { status: 'failed', resultMissing: true, reviewRound: 2 } }],
            workflowTaskRelations: [
              { handoffId: firstReview.id, parentHandoffId: root.id, stepId: 'first', role: 'reviewer', attempt: 1, reviewRound: 1 },
              { handoffId: secondReview.id, parentHandoffId: root.id, stepId: 'second', role: 'reviewer', attempt: 1, reviewRound: 2 },
              { handoffId: executor.id, parentHandoffId: root.id, stepId: 'second', role: 'executor', attempt: 1 },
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
    await progress.getByText('协调 Agent · 合成协调人', { exact: false }).waitFor();
    await progress.getByText('执行 Agent · 合成视频执行人', { exact: true }).waitFor();
    const execution = primary.filter({ hasText: '执行 Agent · 合成视频执行人' });
    await execution.getByRole('button', { name: '次步交付 · 打开执行 DSH 会话', exact: true }).click();
    await page.waitForFunction(() => window.openedHandoffs.at(-1) === 'second-executor');
    const earlier = progress.getByRole('button', { name: '首步交付 · 打开复核 DSH 会话', exact: true });
    const current = progress.getByRole('button', { name: '次步交付 · 打开复核 DSH 会话', exact: true });
    expect(await earlier.count()).toBe(1);
    expect(await primary.filter({ hasText: '复核 Agent · 合成独立审核员' }).count()).toBe(2);
    await current.click();
    await page.waitForFunction(() => window.openedHandoffs.at(-1) === 'second-review');
  } finally {
    await browser.close();
  }
}, 12000);

it('opens the latest CEO task without changing the priority filter or selecting a child session', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React, { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { AssignmentTasks } from './AssignmentDesk.jsx';
        const latest = { id: 'latest-root', goal: '合成标签交付' };
        const child = { id: 'latest-executor', goal: latest.goal };
        const older = { id: 'older-root', goal: '需要决定的旧交办' };
        const unrelated = { id: 'unrelated-root', goal: latest.goal };
        const handoffs = [child, unrelated, latest, older];
        function Desk() {
          const [group, setGroup] = useState();
          return <AssignmentTasks handoffs={handoffs} attributionGoals={new Map()} goalNextSteps={new Map()}
            targets={[{ id: 'draft', goal: '还没有安排的目标' },
              { id: 'planning', goal: '普通拟案中的目标', ceoActiveStage: 'planning' },
              { id: 'staffing', goal: '普通查岗中的目标', ceoActiveStage: 'staffing' },
              { id: 'declined', goal: '老板已拒绝的目标', ceoDecisionDeclined: true },
              { handoffId: unrelated.id }, { handoffId: latest.id, ceoPlanApplied: true },
              { handoffId: older.id, ceoPlanApplied: true }]}
            needsWorkflowDecision={new Set([older.id])} workflowActionChildren={new Set([child.id])}
            statusForTask={() => 'completed'} completedWorkflowIds={new Set([latest.id])}
            onOpenTask={task => { window.openedTask = task.id; }} onOpenTarget={target => { window.openedTarget = target.id; }}
            selectedGroup={group} onGroupChange={setGroup} />;
        }
        createRoot(document.getElementById('root')).render(<Desk />);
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
    page.setDefaultTimeout(3000);
    await page.setContent('<!doctype html><html lang="zh"><body><main id="root"></main></body></html>');
    await page.addScriptTag({ content: outputFiles[0].text });
    const latest = page.getByRole('button', { name: '最近交办：合成标签交付' });
    await latest.press('Enter');
    expect(await page.evaluate(() => window.openedTask)).toBe('latest-root');
    expect(await page.getByRole('button', { name: /待我处理/u }).getAttribute('aria-pressed')).toBe('true');
    await page.getByRole('button', { name: '待我处理 2', exact: true }).waitFor();
    expect(await page.getByText('普通拟案中的目标', { exact: true }).count()).toBe(0);
    expect(await page.getByText('普通查岗中的目标', { exact: true }).count()).toBe(0);
    await page.getByRole('group', { name: '筛选任务状态' }).getByRole('button', { name: /进行中/u }).click();
    await page.getByRole('button', { name: /普通拟案中的目标.*CEO 正在拟案/u }).waitFor();
    await page.getByRole('button', { name: /普通查岗中的目标.*人事正在查岗/u }).waitFor();
    await page.getByRole('group', { name: '筛选任务状态' }).getByRole('button', { name: /已完成/u }).click();
    expect(await latest.count()).toBe(0);
    expect(await page.locator('[data-desk-handoff-id="latest-root"]').count()).toBe(1);
    expect(await page.locator('[data-desk-handoff-id="latest-executor"]').count()).toBe(0);
    await page.getByRole('button', { name: /老板已拒绝的目标.*已决定不执行/u }).click();
    expect(await page.evaluate(() => window.openedTarget)).toBe('declined');
  } finally {
    await browser.close();
  }
}, 12000);
