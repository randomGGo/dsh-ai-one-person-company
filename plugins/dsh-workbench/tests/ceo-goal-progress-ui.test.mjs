import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { it } from 'vitest';

async function withPlanPage(contents, run, { clock = false, secure = false } = {}) {
  const { outputFiles } = await build({
    stdin: {
      contents,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage();
    if (clock) await page.clock.install();
    const html = '<div id="root"></div>';
    if (secure) {
      const url = 'https://ceo-progress-fixture.test/';
      await page.route('**/*', route => route.request().url() === url
        ? route.fulfill({ contentType: 'text/html', body: html }) : route.abort());
      await page.goto(url);
    } else await page.setContent(html);
    await page.addScriptTag({ content: outputFiles[0].text });
    await run(page);
  } finally {
    await browser.close();
  }
}

it('starts automatic arrangement on the same saved idle target with one action and reconciles a lost reply', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoGoalPlan } from './CeoGoalPlan.jsx';
    let current = { status: 'idle' };
    window.starts = [];
    const adapter = { getCeoGoalPlan: async () => current,
      beginCeoGoal: async ({ targetId }) => {
        window.starts.push(targetId);
        current = { status: 'working', handoffId: 'ceo-task', progress: { phase: 'running', agentName: 'CEO Agent' } };
        throw new Error('synthetic lost reply');
      } };
    createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
      target={{ id: 'original-target', goal: '原来的交办目标' }} agents={[]} busy={false} canRequest={true}
      onDraftChange={() => {}} onApplied={() => {}} />);
  `, async page => {
    await page.getByRole('button', { name: '请 CEO 自动安排', exact: true }).click({ timeout: 1500 });
    await page.getByRole('region', { name: 'CEO 拟案进度' }).getByText(/CEO Agent/u).waitFor({ timeout: 1500 });
    await page.waitForFunction(() => JSON.stringify(window.starts) === JSON.stringify(['original-target']));
    if (await page.getByRole('button', { name: '授权并请 CEO 拟方案' }).count()) throw new Error('Unexpected manual authorization');
  });
});

it('reads the original automatic planning state when the first submission loses its start reply', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Workbench } from './Workbench.jsx';
    import { createFixtureAdapter } from '../preview/fixture.mjs';
    const fixture = createFixtureAdapter();
    let state = { status: 'idle' };
    window.calls = [];
    const adapter = { ...fixture,
      getWorkspace: async () => ({ ...await fixture.getWorkspace(), ceoGoalPlanningCapability: true, unassignedTargetHandoffCapability: true }),
      getGenericArchiveState: async () => ({ status: 'unbound' }),
      getCeoGoalPlan: async ({ targetId }) => { window.calls.push(['read', targetId]); return state; },
      beginCeoGoal: async ({ targetId }) => {
        window.calls.push(['begin', targetId]);
        await new Promise(resolve => { window.dropStartReply = resolve; });
        state = { status: 'working', handoffId: 'original-ceo-task', progress: { phase: 'running', agentName: 'CEO Agent' } };
        throw new Error('synthetic lost reply');
      } };
    createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
  `, async page => {
    page.setDefaultTimeout(2500);
    const desk = page.getByRole('region', { name: '交办目标', exact: true });
    const navigation = page.getByRole('navigation', { name: '工作台主导航' });
    await navigation.getByRole('button', { name: /^交办/u }).click();
    await desk.getByRole('textbox', { name: '交办目标', exact: true }).fill('整理公开样例编号的校验说明');
    await desk.getByRole('button', { name: '交给 CEO', exact: true }).click();
    await desk.getByRole('button', { name: '打开原交办', exact: true }).click();
    await page.waitForFunction(() => typeof window.dropStartReply === 'function');
    await page.evaluate(() => window.dropStartReply());
    await page.getByRole('region', { name: 'CEO 拟案进度', exact: true }).getByText(/CEO Agent/u).waitFor({ timeout: 2000 });
    const calls = await page.evaluate(() => window.calls);
    const starts = calls.filter(([kind]) => kind === 'begin');
    if (starts.length !== 1 || calls.some(([, id]) => id !== starts[0][1])) throw new Error('A different target or duplicate start was used');
  }, { secure: true });
}, 15_000);

it('keeps progress visible after a status check and opens the linked DSH session', async () => {
  await withPlanPage(`
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { CeoGoalPlan } from './CeoGoalPlan.jsx';
        const progress = { handoffId: 'planning-task', phase: 'running', agentName: 'CEO Agent', sessionId: 'session-123' };
        const routing = { kind: 'software', projectName: '代码项目' };
        let state = { status: 'working', handoffId: progress.handoffId, progress, routing };
        window.applyPlan = () => { state = { ...state, status: 'applied', businessName: '合成库存项目', receipt: { firstTaskId: 'first-task' } }; };
        window.failReview = () => { state = { ...state, automation: { status: 'blocked', reason: 'stage-failed' },
          executionProgress: { role: 'reviewer', phase: 'failed', resultMissing: true, handoffId: 'review-task', sessionId: 'review-session' } }; };
        const adapter = {
          getCeoGoalPlan: async () => state,
          refreshHandoff: async () => ({}),
          openHandoffSession: async (handoffId) => { window.openedHandoffId = handoffId; },
        };
        createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
          target={{ id: 'target-1', goal: '合成任务' }} agents={[]} busy={false} canRequest={true}
          onDraftChange={() => {}} onApplied={() => {}} />);
  `, async page => {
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
    await page.evaluate(() => window.failReview());
    await page.getByRole('button', { name: '核对方案进度' }).click();
    const review = page.getByRole('region', { name: '任务进度', exact: true });
    await review.getByText('复核回合已结束，未收到复核结论', { exact: true }).waitFor();
    await review.getByRole('button', { name: '打开 DSH 会话' }).click();
    await page.waitForFunction(() => window.openedHandoffId === 'review-task');
  });
});

it('keeps the newer receipt when an initial read and a submission hint arrive late', async () => {
  await withPlanPage(`
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { CeoGoalPlan } from './CeoGoalPlan.jsx';
        const planning = { handoffId: 'planning-task', phase: 'running', agentName: 'CEO Agent', sessionId: 'ceo-session' };
        const working = { status: 'working', handoffId: planning.handoffId, progress: planning };
        const applied = { status: 'applied', businessName: '合成库存项目', receipt: { handoffId: 'root', firstTaskId: 'executor' },
          executionProgress: { handoffId: 'executor', phase: 'running', agentName: '执行 Agent', sessionId: 'exec-session' } };
        let reads = 0;
        const adapter = {
          getCeoGoalPlan: () => ++reads === 1 ? new Promise(resolve => { window.finishInitialRead = () => resolve(working); }) : Promise.resolve(applied),
          refreshHandoff: async () => ({}),
          openHandoffSession: async (id) => { window.openedHandoffId = id; },
        };
        const root = createRoot(document.getElementById('root'));
        const render = hint => root.render(<CeoGoalPlan adapter={adapter}
          target={{ id: 'target-1', goal: '合成任务', ceoGoalProgress: hint }} agents={[]} busy={false} canRequest={true}
          onDraftChange={() => {}} onApplied={() => {}} />);
        window.pushOldHint = () => render({ ...working });
        render(working);
  `, async page => {
    await page.waitForFunction(() => typeof window.finishInitialRead === 'function');
    await page.getByRole('button', { name: '核对方案进度' }).click();
    await page.getByText('业务归属 · 合成库存项目', { exact: true }).waitFor();
    await page.evaluate(async () => {
      window.finishInitialRead();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      window.pushOldHint();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const execution = page.getByRole('region', { name: '任务进度', exact: true });
    await execution.getByRole('button', { name: '打开 DSH 会话' }).click({ timeout: 1500 });
    await page.waitForFunction(() => window.openedHandoffId === 'executor');
    await page.getByRole('status').filter({ hasText: '已核对方案状态 · 方案已保存' }).waitFor();
  });
});

it('reads the saved plan on the same click when the individual DSH session refresh fails', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoGoalPlan } from './CeoGoalPlan.jsx';
    const cached = { status: 'working', handoffId: 'planning-task',
      progress: { handoffId: 'planning-task', phase: 'running', agentName: 'CEO Agent' } };
    let mine = cached;
    const finishPlan = () => { mine = { status: 'applied', businessName: '库存业务',
      receipt: { handoffId: 'root', firstTaskId: 'executor' },
      executionProgress: { handoffId: 'executor', phase: 'running', agentName: '代码 Agent', sessionId: 'executor-session' } }; };
    window.refreshes = 0;
    const adapter = { getCeoGoalPlan: async () => mine,
      refreshHandoff: async () => { window.refreshes++; finishPlan(); throw new Error('测试会话刷新失败'); },
      openHandoffSession: async (id) => { window.sessionHandoff = id; } };
    createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
      target={{ id: 'target-1', goal: '合成任务', ceoGoalProgress: cached }} agents={[]} busy={false} canRequest={true}
      onDraftChange={() => {}} onApplied={() => {}} />);
  `, async page => {
    await page.getByRole('region', { name: 'CEO 拟案进度' }).waitFor();
    await page.getByRole('button', { name: '核对方案进度' }).click();
    await page.getByRole('status').filter({ hasText: '已核对方案状态 · 方案已保存' }).waitFor({ timeout: 1500 });
    await page.getByRole('region', { name: '任务进度', exact: true }).getByRole('button', { name: '打开 DSH 会话' }).click();
    await page.waitForFunction(() => window.refreshes === 1 && window.sessionHandoff === 'executor');
  }, { clock: true });
});

it('shows an already saved plan on one click without waiting on the previous DSH session', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoGoalPlan } from './CeoGoalPlan.jsx';
    const working = { status: 'working', handoffId: 'planning-task',
      progress: { handoffId: 'planning-task', phase: 'running', agentName: 'CEO Agent' } };
    const applied = { status: 'applied', handoffId: 'planning-task', businessName: '库存业务',
      receipt: { handoffId: 'root', firstTaskId: 'executor' },
      executionProgress: { handoffId: 'executor', phase: 'running', agentName: '代码 Agent', sessionId: 'executor-session' } };
    let reads = 0;
    const adapter = { getCeoGoalPlan: () => ++reads === 1 ? Promise.resolve(working)
      : new Promise(resolve => { window.returnSavedPlan = () => resolve(applied); }),
      refreshHandoff: () => new Promise(() => { window.refreshStarted = true; }),
      openHandoffSession: async id => { window.openedHandoffId = id; } };
    createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
      target={{ id: 'target-1', goal: '合成任务' }} agents={[]} busy={false} canRequest={true}
      onDraftChange={() => {}} onApplied={() => {}} />);
  `, async page => {
    await page.getByRole('button', { name: '核对方案进度' }).click();
    await page.getByText('正在核对方案进度…', { exact: true }).waitFor({ timeout: 1500 });
    await page.getByRole('region', { name: 'CEO 拟案进度' }).getByText(/CEO Agent/u).waitFor();
    await page.evaluate(() => window.returnSavedPlan());
    await page.getByText('业务归属 · 库存业务', { exact: true }).waitFor({ timeout: 1500 });
    await page.getByRole('status').filter({ hasText: '已核对方案状态 · 方案已保存' }).waitFor();
    await page.getByRole('region', { name: '任务进度', exact: true }).getByRole('button', { name: '打开 DSH 会话' }).click();
    await page.waitForFunction(() => window.openedHandoffId === 'executor' && !window.refreshStarted, null, { timeout: 1500 });
  }, { clock: true });
});

it('keeps the last saved plan and tells the user when a cold read of an applied plan fails', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoGoalPlan } from './CeoGoalPlan.jsx';
    const cached = { status: 'applied', businessName: '库存业务',
      receipt: { handoffId: 'root', firstTaskId: 'executor' },
      executionProgress: { handoffId: 'executor', phase: 'completed', agentName: '代码 Agent', sessionId: 'executor-session' } };
    let count = 0;
    const adapter = { getCeoGoalPlan: async () => {
      if ([1, 2, 4].includes(++count)) throw new Error('测试方案读取失败');
      return cached;
    } };
    createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
      target={{ id: 'target-1', goal: '合成任务', ceoGoalProgress: cached }} agents={[]} busy={false} canRequest={true}
      onDraftChange={() => {}} onApplied={() => {}} />);
  `, async page => {
    const status = page.getByRole('status').filter({ hasText: '暂时无法读取方案进度' });
    const check = page.getByRole('button', { name: '核对方案进度' });
    await status.waitFor({ timeout: 1500 });
    await page.getByText('业务归属 · 库存业务', { exact: true }).waitFor();
    await check.click();
    await status.waitFor({ timeout: 1500 });
    if (await page.getByText(/已核对方案状态/u).count()) throw new Error('Failed read marked as successful');
    await check.click();
    await page.getByText(/已核对方案状态 · 方案已保存/u).waitFor();
    await status.waitFor({ state: 'hidden' });
    await check.click();
    await status.waitFor({ timeout: 1500 });
    if (await page.getByText(/已核对方案状态/u).count()) throw new Error('Previous check shown as successful after a failed read');
  });
});

it('recovers progress automatically after a transient read failure', async () => {
  await withPlanPage(`
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { CeoGoalPlan } from './CeoGoalPlan.jsx';
        const working = { status: 'working', handoffId: 'planning-task',
          progress: { handoffId: 'planning-task', phase: 'running', agentName: 'CEO Agent' } };
        let calls = 0;
        const adapter = { getCeoGoalPlan: async () => {
          if (++calls === 1) return working;
          if (calls === 2) throw new Error('test transient read error');
          return { status: 'applied', receipt: { handoffId: 'root', firstTaskId: 'executor' },
            businessName: '合成库存项目', executionProgress: { handoffId: 'executor', phase: 'running', agentName: '执行 Agent', sessionId: 'exec-session' } };
        } };
        createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
          target={{ id: 'target-1', goal: '合成任务' }} agents={[]} busy={false} canRequest={true}
          onDraftChange={() => {}} onApplied={() => {}} />);
  `, async page => {
    const planning = page.getByRole('region', { name: 'CEO 拟案进度' });
    await planning.getByRole('status').filter({ hasText: '正在执行 · CEO Agent' }).waitFor();
    await page.clock.runFor(2600);
    await page.getByText(/暂时无法读取方案进度/u).waitFor({ timeout: 1500 });
    await page.clock.runFor(2600);
    await page.getByRole('region', { name: '任务进度', exact: true }).getByText(/执行 Agent/u).waitFor({ timeout: 1500 });
  }, { clock: true });
});

it('restores a running task’s Token receipts after a temporary read timeout without any clicks', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoTaskTokenUsage } from './CeoGoalPlan.jsx';
    const receipt = (status, requests, totalTokens) => ({
      receipt: { handoffId: 'root' }, automation: { status },
      tokens: { status: 'complete', requests, knownRequests: requests, stages: [],
        usage: { inputTokens: totalTokens - 200, outputTokens: 200, totalTokens } },
    });
    window.receiptReads = 0;
    const adapter = { getCeoGoalPlan: async ({ targetId }) => {
      if (targetId !== 'target-1') throw new Error('Wrong target');
      if (++window.receiptReads === 1) return receipt('in-progress', 1, 1200);
      if (window.receiptReads === 2) return new Promise(resolve => {
        window.finishOldRead = () => resolve(receipt('in-progress', 2, 1500));
      });
      return receipt('awaiting-acceptance', 3, 2600);
    } };
    createRoot(document.getElementById('root')).render(<CeoTaskTokenUsage adapter={adapter}
      targetId="target-1" handoffId="root" />);
  `, async page => {
    const usage = page.getByLabel('本次交办 Token 用量');
    await usage.getByText(/1\/1 次有回执/u).waitFor();
    await page.clock.runFor(2600);
    await page.waitForFunction(() => window.receiptReads === 2);
    await page.clock.runFor(15000);
    await page.getByRole('status').filter({ hasText: '正在自动重试' }).waitFor({ timeout: 1500 });
    await page.getByRole('button', { name: '重试读取用量' }).waitFor({ state: 'hidden', timeout: 1500 });
    await usage.getByText(/1\/1 次有回执/u).waitFor({ timeout: 1500 });
    await page.clock.runFor(2600);
    await usage.getByText(/3\/3 次有回执/u).waitFor({ timeout: 1500 });
    await page.evaluate(() => window.finishOldRead());
    await page.clock.runFor(5000);
    await usage.getByText(/3\/3 次有回执/u).waitFor({ timeout: 1500 });
    await page.getByRole('button', { name: '重试读取用量' }).waitFor({ state: 'hidden', timeout: 1500 });
    if (await page.evaluate(() => window.receiptReads) !== 3) throw new Error('Finished receipt kept polling');
  }, { clock: true });
});

it('offers a manual receipt check if the automatic retry also fails', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoTaskTokenUsage } from './CeoGoalPlan.jsx';
    window.receiptReads = 0;
    const adapter = { getCeoGoalPlan: async () => {
      if (++window.receiptReads < 3) throw new Error('Receipt temporarily unavailable');
      return { receipt: { handoffId: 'root' }, tokens: { status: 'complete', requests: 1, knownRequests: 1, stages: [] } };
    } };
    createRoot(document.getElementById('root')).render(<CeoTaskTokenUsage adapter={adapter}
      targetId="target-1" handoffId="root" />);
  `, async page => {
    await page.getByRole('status').filter({ hasText: '正在自动重试' }).waitFor();
    await page.clock.runFor(7500);
    if (await page.evaluate(() => window.receiptReads) !== 2) throw new Error('Failed receipt kept polling');
    await page.getByRole('button', { name: '重试读取用量' }).click();
    await page.getByLabel('本次交办 Token 用量').getByText(/1\/1 次有回执/u).waitFor();
  }, { clock: true });
});

it('continues the original ambiguous business assignment with one explicit choice', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoGoalPlan } from './CeoGoalPlan.jsx';
    const cards = [
      { id: 'a', title: '合成库存项目', projectName: '合成一期库存' },
      { id: 'b', title: '合成库存项目', projectName: '合成二期库存' },
    ];
    let plan = { status: 'question', handoffId: 'original-plan',
      proposal: { reason: '目标匹配多张业务卡片', question: '同名业务，请填写所属项目名称。' },
      scope: { automated: true, businessCardIds: cards.map(card => card.id), cards },
      automation: { status: 'needs-clarification' } };
    window.businessSelections = [];
    const adapter = { getCeoGoalPlan: async () => plan, beginCeoGoal: async request => {
      window.businessSelections.push(request);
      plan = { status: 'working', handoffId: 'continued-plan', automation: { status: 'planning' },
        progress: { phase: 'planning', agentName: 'CEO Agent' } };
      return plan;
    } };
    createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
      target={{ id: 'target-1', goal: '给合成库存项目整理交接要点' }} agents={[]}
      onDraftChange={() => {}} onApplied={() => {}} />);
  `, async page => {
    const choices = page.getByRole('group', { name: '请选择交办所属业务', exact: true });
    await choices.getByRole('button', { name: '按「合成一期库存」继续', exact: true }).waitFor({ timeout: 1500 });
    if (await page.getByRole('textbox').count()) throw new Error('Business names still require typing');
    await choices.getByRole('button', { name: '按「合成二期库存」继续', exact: true }).click();
    await page.getByRole('region', { name: 'CEO 拟案进度' }).waitFor({ timeout: 1500 });
    await page.waitForFunction(() => JSON.stringify(window.businessSelections) === JSON.stringify([
      { targetId: 'target-1', previousHandoffId: 'original-plan', clarification: '合成二期库存' },
    ]), null, { timeout: 1500 });
  });
});

it('opens the real CEO planning session while external delivery remains pending', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoGoalPlan } from './CeoGoalPlan.jsx';
    const plan = { status: 'ready', handoffId: 'plan-handoff', proposalDigest: 'draft',
      progress: { handoffId: 'plan-handoff', phase: 'completed', agentName: 'CEO Agent', sessionId: 'original-ceo-session' },
      automation: { status: 'needs-approval', reason: 'execution-boundary' },
      scope: { cards: [{ id: 'card', title: '合成试用', projectName: '合成试用' }] },
      proposal: { kind: 'existing', reason: '需要确认对外发送', cardId: 'card',
        steps: [{ title: '拟写通知', acceptance: '只出文字' }] }
    };
    const adapter = { getCeoGoalPlan: async () => plan,
      openHandoffSession: async id => { window.openedHandoff = id; } };
    createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
      target={{ id: 'target', goal: '写一份通知并对外发送' }} agents={[]} busy={false} canRequest={true}
      onDraftChange={() => {}} onApplied={() => { throw new Error('Must stay pending'); }} />);
  `, async page => {
    await page.getByText('执行步骤超出当前授权范围，等待你决定。', { exact: true }).waitFor();
    const session = page.getByRole('region', { name: 'CEO 拟案会话', exact: true });
    await session.getByText(/CEO 拟案已完成/u).waitFor({ timeout: 1500 });
    await session.getByRole('button', { name: '打开 DSH 会话', exact: true }).click();
    await page.waitForFunction(() => window.openedHandoff === 'plan-handoff');
    if (await page.getByRole('button', { name: '确认方案并派发第一步' }).count()) {
      throw new Error('A decision-pending plan exposes a dispatch action');
    }
  });
});

it('declines a major decision in one click and keeps the original CEO session accessible', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoGoalPlan } from './CeoGoalPlan.jsx';
    let plan = { status: 'question', handoffId: 'planning-task', proposalDigest: 'current-digest',
      scope: { automated: true }, automation: { status: 'needs-approval', reason: 'execution-boundary' },
      progress: { handoffId: 'planning-task', phase: 'completed', sessionId: 'planning-session' },
      proposal: { reason: '需要决定是否外发', question: '是否外发？',
        decision: { category: 'data_access', recommendation: '由用户决定', impact: '对外提供操作卡' } } };
    window.ownerDeclines = [];
    window.declineUpdates = 0;
    const adapter = { getCeoGoalPlan: async () => plan, declineCeoGoalDecision: async input => {
      window.ownerDeclines.push(input);
      plan = { ...plan, automation: { status: 'declined', reason: 'owner-declined' } };
      throw new Error('Reply lost after the owner decision was saved');
    }, openHandoffSession: async id => { window.openedHandoff = id; } };
    createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
      target={{ id: 'target-1', goal: '对外发送合成操作卡' }} agents={[]}
      onDecisionDeclined={() => window.declineUpdates++} onDraftChange={() => {}} onApplied={() => {}}><button type="button">手动安排</button></CeoGoalPlan>);
  `, async page => {
    const decline = page.getByRole('button', { name: '不执行此交办', exact: true });
    await decline.waitFor({ timeout: 1500 });
    for (const name of ['手动安排', '记录答复并核对拟案范围']) {
      if (await page.getByRole('button', { name }).count()) throw new Error('The paused proposal exposes another dispatch path');
    }
    await decline.click();
    await page.getByText('你已决定不执行。原方案和会话仍可查看。', { exact: true }).waitFor({ timeout: 1500 });
    await page.getByRole('region', { name: '原决策建议', exact: true }).waitFor({ timeout: 1500 });
    await page.getByText('是否外发？', { exact: true }).waitFor({ timeout: 1500 });
    await decline.waitFor({ state: 'hidden', timeout: 1500 });
    await page.getByRole('region', { name: 'CEO 拟案会话', exact: true }).getByRole('button', { name: '打开 DSH 会话' }).click();
    await page.waitForFunction(() => window.declineUpdates === 1 && window.openedHandoff === 'planning-task'
      && JSON.stringify(window.ownerDeclines) === JSON.stringify([
      { targetId: 'target-1', handoffId: 'planning-task', proposalDigest: 'current-digest' },
    ]), null, { timeout: 1500 });
  });
});

it('approves a verified staffing recommendation in place and leaves file permission pending', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoGoalPlan } from './CeoGoalPlan.jsx';
    const manager = { id: 'dsh-workbench-default-org-v1-project-manager', name: '项目管理 Agent', status: 'enabled' };
    let plan = { status: 'ready', handoffId: 'planning-task', proposalDigest: 'staffing-digest',
      scope: { automated: true, cards: [] }, automation: { status: 'needs-staffing', approvalRole: '软件开发' },
      proposal: { kind: 'new', projectName: '合成代码项目', title: '合成代码项目', reason: '缺少软件开发岗',
        steps: [{ title: '编写去重脚本', acceptance: '用公开样例核对结果', executionKind: 'file_write', requiredFiles: ['dedup.py'] }] } };
    window.approvedStaffing = [];
    const adapter = { getCeoGoalPlan: async () => plan, createAgent: async payload => {
      window.approvedStaffing.push(payload);
      plan = { status: 'applied', receipt: { targetId: 'target-1', cardId: 'code', handoffId: 'original-task', firstTaskId: null },
        automation: { status: 'needs-workspace', reason: 'needs-file-workspace' } };
      return { id: 'hired-agent' };
    } };
    createRoot(document.getElementById('root')).render(<CeoGoalPlan adapter={adapter}
      target={{ id: 'target-1', goal: '编写去重脚本' }} agents={[manager]}
      onStaffing={() => { throw new Error('This flow should stay on the original task'); }}
      onDraftChange={() => {}} onApplied={() => {}} />);
  `, async page => {
    const approval = page.getByRole('region', { name: '补岗决定', exact: true });
    await approval.getByText(/合成代码项目.*软件开发/u).waitFor({ timeout: 1500 });
    if (await page.evaluate(() => window.approvedStaffing.length)) throw new Error('Created an agent without explicit approval');
    await approval.getByRole('button', { name: '批准新增 Agent 并继续', exact: true }).click({ timeout: 1500 });
    await page.getByText('该任务需要指定文件工作区后才能继续。', { exact: true }).waitFor({ timeout: 1500 });
    await page.waitForFunction(() => JSON.stringify(window.approvedStaffing) === JSON.stringify([{
      requestId: 'ceo-staffing-direct-staffing-digest', name: '软件开发', projectName: '合成代码项目',
      managerId: 'dsh-workbench-default-org-v1-project-manager', description: '编写去重脚本', deliverables: '用公开样例核对结果',
      ceoStaffing: { targetId: 'target-1', handoffId: 'planning-task', proposalDigest: 'staffing-digest', projectName: '合成代码项目', approvalRole: '软件开发' },
    }]), null, { timeout: 1500 });
  });
});

it('opens first workspace approval only for the still-open new submission and keeps the manual fallback', async () => {
  await withPlanPage(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CeoGoalPlan } from './CeoGoalPlan.jsx';
    const wanted = { status: 'applied',
      automation: { status: 'needs-workspace', reason: 'needs-file-workspace' },
      receipt: { targetId: 'target-1', handoffId: 'root-1', cardId: 'card-1', firstTaskId: null } };
    let plan = { status: 'working', handoffId: 'planning-task' };
    let fail = true;
    const adapter = { getCeoGoalPlan: async () => plan };
    const root = createRoot(document.getElementById('root'));
    window.opened = [];
    window.setPlan = (kind) => {
      plan = kind === 'foreign' ? { ...wanted, receipt: { ...wanted.receipt, targetId: 'foreign-target' } }
        : kind === 'major' ? { ...wanted, automation: { status: 'blocked', reason: 'execution-boundary' } }
        : wanted;
    };
    window.renderPlan = (fresh) => root.render(<CeoGoalPlan key={String(fresh)} adapter={adapter}
      target={{ id: 'target-1', goal: '合成任务' }} agents={[]} openWorkspaceOnNeeded={fresh}
      onDraftChange={() => {}} onApplied={(receipt, trigger, automatic) => {
        window.opened.push([receipt.handoffId, trigger.tagName, Boolean(automatic)]);
        if (fail) { fail = false; throw new Error('测试首次跳转失败'); }
      }} />);
    window.renderPlan(true);
  `, async page => {
    const check = page.getByRole('button', { name: '核对方案进度' });
    await check.waitFor();
    for (const kind of ['foreign', 'major']) {
      await page.evaluate(value => window.setPlan(value), kind);
      await check.click();
      await page.getByText(/已核对方案状态 · 方案已保存/u).waitFor();
      if ((await page.evaluate(() => window.opened.length)) !== 0) throw new Error('An unrelated plan opened automatically');
    }
    await page.evaluate(() => window.setPlan('workspace'));
    await check.click();
    await page.waitForFunction(() => JSON.stringify(window.opened) === JSON.stringify([['root-1', 'H3', true]]), null, { timeout: 2000 });
    await page.getByRole('alert').filter({ hasText: '测试首次跳转失败' }).waitFor();
    await check.click();
    const open = page.getByRole('button', { name: '查看任务与方案' });
    await open.click();
    await page.waitForFunction(() => JSON.stringify(window.opened) === JSON.stringify([['root-1', 'H3', true], ['root-1', 'BUTTON', false]]));
    await page.evaluate(() => window.renderPlan(false));
    await open.waitFor();
    if ((await page.evaluate(() => window.opened.length)) !== 2) throw new Error('Reopening the plan redirected again');
  });
}, 12000);
