import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('reads only the workflow data needed by a child, existing plan, or new plan', async () => {
  const { outputFiles } = await build({
    stdin: { contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { GoalWorkflowPanel } from './GoalWorkflowPanel.jsx';
      import { goalWorkflowAcceptanceLines } from '../shared/goal-workflow-acceptance.mjs';
      const root = createRoot(document.getElementById('root'));
      const planDrafts = new Map();
      const calls = window.panelReads = [];
      const planWrites = window.planWrites = [];
      let storedPlan = null;
      async function savePlan(input) {
        if (input.action === 'dispatch') {
          storedPlan = { ...storedPlan, steps: storedPlan.steps.map(step => step.id === input.stepId
            ? { ...step, status: 'dispatched', attempt: 1, assigneeId: input.agentId, childHandoffId: 'assigned-child' }
            : step) };
          return storedPlan;
        }
        planWrites.push(input);
        if (window.rejectInvalidPlanOnce) {
          window.rejectInvalidPlanOnce = false;
          throw Object.assign(new Error('必交文件路径不能重复。'), { code: 'plan-input-invalid' });
        }
        if (!window.storePlanBeforeError) throw new Error('合成保存失败');
        storedPlan = { handoffId: input.handoffId, status: 'active', steps: input.steps.map((step, index) => ({
          ...step, id: 'saved-step-' + index, status: 'planned', attempt: 0,
          acceptanceItems: goalWorkflowAcceptanceLines(step.acceptance).map((criterion, item) => {
            const scenario = step.acceptanceScenarios?.[item];
            return { id: 'check-' + item, criterion, ...(scenario && { scenario }) };
          }),
        })) };
        throw new Error('合成保存回执失联');
      }
      const child = { id: 'assigned-child', goal: '合成子任务', execution: { status: 'pending' } };
      const card = { responsibleAgentId: 'executor', projectName: '合成项目' };
      const roleAgents = [{id: 'executor', name: '合成执行', status: 'enabled', projectName: card.projectName},
        {id: 'reviewer', name: '合成复核', status: 'enabled', projectName: card.projectName}];
      const roleStep = { id: 'role-step', title: '角色选择合成步骤', acceptance: '核对结果', status: 'planned', attempt: 0,
        executionKind: 'local_text', assigneeId: 'executor' };
      window.continuationPreviewCalls = [];
      window.continuationIssueCalls = [];
      const returnedStep = { ...roleStep, status: 'rework', attempt: 1, reviewerAgentId: 'reviewer',
        review: { decision: 'rework', ownerDeliveryReturn: true } };
      const assigned = [];
      const reworkSteps = Array.from({ length: 12 }, (_, index) => ({ id: 'rework-step-' + index,
        title: '合成返工步骤 ' + index, acceptance: '核对结果', executionKind: 'file_write', requiredFiles: ['delivery.txt'],
        status: index === 0 ? 'accepted' : 'planned', attempt: index === 0 ? 2 : 0 }));
      const historicalRework = { receiptId: 'historical-rework', status: 'finished', expiresAt: 0, executorUsed: 1, reviewerUsed: 1,
        additionalBudgets: { executorModelRequests: 1, reviewerModelRequests: 1, maxAdditionalDispatches: 2 }, tasks: [] };
      const adapter = {
        async getGoalWorkflow(id) {
          calls.push(['workflow', id]);
          if (id === 'template-unavailable' && window.returnWrongPlanOnce) {
            window.returnWrongPlanOnce = false;
            return { handoffId: 'other-task', status: 'active', steps: [] };
          }
          if (id === 'externally-planned' && window.publishDifferentPlan) return { handoffId: id, status: 'active', steps: [
            { id: 'external-step', title: '另一个窗口的计划', acceptance: '有记录', status: 'planned', attempt: 0 },
          ] };
          if (storedPlan?.handoffId === id) return storedPlan;
          if (id === 'role-picker' || id === 'role-picker-renew') return { handoffId: id, status: 'active', steps: [roleStep] };
          if (id.startsWith('role-picker-return')) return { handoffId: id, status: 'active', steps: [returnedStep] };
          if (id === 'role-picker-started') return { handoffId: id, status: 'active', steps: [{ ...roleStep, status: 'submitted' }] };
          if (id === 'stale') return new Promise(resolve => { window.finishOldRead = () => resolve(null); });
          if (id === 'deadline-plan' && !window.finishDeadlinePlan) return new Promise(resolve => {
            window.finishDeadlinePlan = () => resolve({ handoffId: id, status: 'active', steps: [] });
          });
          if (id.startsWith('slow-plan')) return new Promise(resolve => { window.finishSlowPlan = () => resolve(null); });
          if (id === 'child') return { handoffId: id, status: 'child', parentHandoffId: 'parent', steps: [] };
          if (id === 'parent') return { handoffId: id, status: 'active', steps: [] };
          if (id === 'rework-batch' || id === 'rework-fallback') return { handoffId: id, status: 'active',
            steps: [roleStep, ...(id === 'rework-batch' ? reworkSteps : reworkSteps.slice(0, 2))] };
          if (['control-stale', 'control-parent'].includes(id)) return { handoffId: id, status: 'active', steps: [
            { id: 'dispatch-step', title: '已派发的合成步骤', acceptance: '可核对', status: 'dispatched', attempt: 1, childHandoffId: child.id },
          ] };
          return null;
        },
        async getGoalWorkflowContinuation(id) {
          if (id.startsWith('role-picker-return')) return { handoffId: id, grantId: 'returned-grant', status: 'paused',
            reason: 'owner-delivery-returned', dispatches: 2, maxDispatches: 2, modelRequests: 2, maxModelRequests: 2,
            policy: { finalTextReview: true },
            decisions: id.endsWith('-pending') ? [{ decisionId: 'pending', version: 1, question: '核对重大变更', status: 'pending_user' }] : [] };
          return id === 'role-picker-renew' ? { handoffId: id, grantId: 'synthetic-grant', status: 'paused',
            dispatches: 1, maxDispatches: 2, modelRequests: 1, maxModelRequests: 2 } : null;
        },
        async previewGoalWorkflowContinuation(input) {
          window.continuationPreviewCalls.push(input);
          if (input.handoffId === 'role-picker-return') return { rootHandoffId: input.handoffId,
            previewDigest: 'returned-preview', maxDispatches: 4, participants: {}, ownerReturnedTextSteps: ['role-step'],
            usedDispatches: 2, usedModelRequests: 2 };
          return { previewDigest: 'preview-synthetic', maxDispatches: 2, participants: {} };
        },
        async issueGoalWorkflowContinuation(input) { window.continuationIssueCalls.push(input); },
        async getGoalWorkflowSuggestion(id) {
          calls.push(['suggestion', id]);
          if (id === 'template-slow' || id === 'deadline-plan') return new Promise(resolve => {
            window.finishTemplateRead = () => resolve({ kind: 'software', steps: [], agentIds: [] });
          });
          if (id === 'template-unavailable') throw new Error('fixture template unavailable');
          return { kind: 'software', steps: [], agentIds: [] };
        },
        async listAssignedTaskControls(id) {
          calls.push(['controls', id]);
          if (id === 'control-stale') return new Promise(resolve => {
            window.finishStaleControlRead = () => resolve([
              { controlId: 'stale-control', childHandoffId: child.id, status: 'authorized', expiresAt: Date.now() + 60_000 },
            ]);
          });
          if (id !== 'control-parent') return [];
          if (!window.finishInitialControlRead) return new Promise((_resolve, reject) => {
            window.finishInitialControlRead = () => reject(new Error('fixture slow control read unavailable'));
          });
          if (!window.allowControlReads) throw new Error('fixture control read unavailable');
          return [...assigned];
        },
        async previewAssignedTaskControl(input) { return { expiresAt: input.expiresAt, previewDigest: 'synthetic', choice: 'new' }; },
        async issueAssignedTaskControl(input) {
          calls.push(['issue', input.childHandoffId]);
          assigned.push({ controlId: 'fixture-control', childHandoffId: input.childHandoffId, status: 'authorized', expiresAt: input.expiresAt });
          window.allowControlReads = false;
          throw new Error('fixture write reply lost');
        },
        async getRecoveredReviewReworkStates({ handoffId, stepIds }) {
          calls.push(['rework-batch', handoffId, stepIds]);
          if (handoffId === 'rework-fallback') return { states: [] };
          return { states: stepIds.map(stepId => ({ stepId, receipt: stepId === 'rework-step-0' ? historicalRework : null })) };
        },
        async getRecoveredReviewReworkState({ handoffId, stepId }) {
          calls.push(['rework-single', handoffId, stepId]);
          return { receipt: stepId === 'rework-step-0' ? historicalRework : null };
        },
        ...Object.fromEntries(['previewRecoveredReviewRework', 'approveRecoveredReviewRework', 'reserveRecoveredReviewRework',
          'previewRecoveredReviewReworkActivation', 'activateRecoveredReviewRework', 'revokeRecoveredReviewRework'].map(name =>
          [name, async () => { throw new Error('unexpected rework mutation'); }])),
      };
      const focusPlan = field => field.focus();
      window.openWorkflow = id => root.render(<GoalWorkflowPanel key={id} adapter={adapter} planDrafts={planDrafts} handoff={{ id, agentId: card.responsibleAgentId, snapshot: { card } }} agents={roleAgents} onAction={savePlan}
        handoffs={[child]} workspaceBindingVersions={{}} onFocusPlanInput={focusPlan} />);
    `, resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'), loader: 'jsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await page.setContent('<!doctype html><main class="workbench command-workbench"><aside id="root" class="detail-panel wb-ui-surface"></aside></main>');
    for (const stylesheet of ['workbench.css', 'interface.css']) {
      await page.addStyleTag({ content: readFileSync(new URL('../src/client/' + stylesheet, import.meta.url), 'utf8') });
    }
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.evaluate(() => window.openWorkflow('stale'));
    await page.waitForFunction(() => typeof window.finishOldRead === 'function');
    await page.evaluate(() => window.openWorkflow('child'));
    await page.getByText(/^工作流子任务 · /u).waitFor();
    await page.evaluate(() => window.finishOldRead());
    await page.evaluate(() => window.openWorkflow('parent'));
    await page.getByText('状态：进行中', { exact: true }).waitFor();
    await page.evaluate(() => window.openWorkflow('template-slow'));
    await page.waitForFunction(() => typeof window.finishTemplateRead === 'function');
    const title = page.getByLabel('任务标题');
    await title.fill('等待建议时填写的计划', { timeout: 3000 });
    await page.evaluate(() => window.finishTemplateRead());
    await page.getByRole('button', { name: '载入模板建议' }).waitFor();
    expect(await page.getByRole('button', { name: '载入模板建议' }).isEnabled()).toBe(false);
    expect(await title.inputValue()).toBe('等待建议时填写的计划');
    await title.clear();
    expect(await page.evaluate(() => window.panelReads)).toEqual([
      ['workflow', 'stale'], ['workflow', 'child'], ['workflow', 'parent'],
      ['workflow', 'template-slow'], ['suggestion', 'template-slow'],
    ]);
    await page.evaluate(() => window.openWorkflow('template-unavailable'));
    await page.getByText('模板建议暂不可用，可以手动填写计划。').waitFor();
    expect(await title.getAttribute('aria-invalid')).toBe('false');
    await page.setViewportSize({ width: 540, height: 540 });
    const savePlan = page.getByRole('button', { name: '保存工作流计划' });
    const acceptance = page.getByLabel('验收标准', { exact: true });
    const files = page.getByLabel('必交文件（可选）', { exact: true });
    const addStep = page.getByRole('button', { name: '添加步骤' });
    const planOptions = page.locator('details.workflow-plan-options > summary');
    await planOptions.and(page.getByText('文件、执行与验收细则', { exact: true })).waitFor();
    expect(await files.isVisible()).toBe(false);
    expect(await page.getByRole('combobox', { name: '执行类型' }).isVisible()).toBe(false);
    expect(await page.getByRole('checkbox', { name: '填写逐项验收场景' }).isVisible()).toBe(false);
    await savePlan.press('Enter');
    await expect.poll(() => title.evaluate(el => el === document.activeElement)).toBe(true);
    await page.getByText('请填写任务标题。', { exact: true }).waitFor();
    await title.fill('手工计划');
    await acceptance.fill('验'.repeat(490));
    await savePlan.press('Enter');
    await expect.poll(() => acceptance.evaluate(el => el === document.activeElement)).toBe(true);
    await page.getByText('子任务目标超出 1 字，请缩短标题或验收标准。', { exact: true }).waitFor();
    await acceptance.fill('验'.repeat(489));
    expect(await acceptance.getAttribute('aria-invalid')).toBe('false');
    await planOptions.press('Enter');
    const [optionsWidth, optionsScrollWidth] = await planOptions.locator('..').evaluate(region => [region.clientWidth, region.scrollWidth]);
    expect(optionsScrollWidth).toBeLessThanOrEqual(optionsWidth + 1);
    const executionKind = page.getByRole('combobox', { name: '执行类型' });
    await executionKind.selectOption('file_write');
    await executionKind.selectOption('local_text');
    expect(await executionKind.isVisible()).toBe(true);
    await files.fill(Array.from({ length: 21 }, (_, index) => `out/${index}.md`).join('\n'));
    await planOptions.press('Enter');
    expect(await files.isVisible()).toBe(false);
    await savePlan.press('Enter');
    await expect.poll(() => files.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await files.isVisible()).toBe(true);
    expect(await page.evaluate(() => window.planWrites.length)).toBe(0);
    await files.fill('out/readme.md\nout/changes.md');
    await planOptions.getByText('2 个必交文件', { exact: true }).waitFor();
    await addStep.press('Enter');
    await expect.poll(() => title.nth(1).evaluate(el => el === document.activeElement)).toBe(true);
    await title.nth(1).fill('第二步草稿');
    await page.evaluate(() => window.openWorkflow('separate-plan'));
    await title.waitFor();
    expect(await title.inputValue()).toBe('');
    await page.evaluate(() => window.openWorkflow('template-unavailable'));
    await title.nth(1).waitFor();
    expect(await title.nth(1).inputValue()).toBe('第二步草稿');
    expect(await files.first().isVisible()).toBe(false);
    await planOptions.first().getByText('2 个必交文件', { exact: true }).waitFor();
    await planOptions.first().press('Enter');
    expect(await files.first().inputValue()).toBe('out/readme.md\nout/changes.md');
    await page.getByRole('button', { name: '移除此步骤 · 步骤 2', exact: true }).press('Enter');
    await expect.poll(() => title.evaluate(el => el === document.activeElement)).toBe(true);
    for (let index = 1; index < 12; index += 1) await addStep.press('Enter');
    expect(await addStep.isEnabled()).toBe(false);
    await page.getByText('已达到 12 步上限。', { exact: true }).waitFor();
    const removeStep = page.getByRole('button', { name: '移除此步骤' });
    while (await removeStep.count()) await removeStep.last().press('Enter');
    await acceptance.fill('检查两份发布文件');
    await page.getByRole('combobox', { name: '执行类型' }).selectOption('file_write');
    const scenario = page.getByRole('checkbox', { name: '填写逐项验收场景' });
    await scenario.check();
    await planOptions.press('Enter');
    expect(await scenario.isVisible()).toBe(false);
    await savePlan.press('Enter');
    await scenario.and(page.locator(':focus')).waitFor();
    expect(await page.evaluate(() => window.planWrites.length)).toBe(0);
    await page.getByText('检查两份发布文件 · 待补齐', { exact: true }).press('Enter');
    await page.getByLabel('输入或前置条件').fill('两个发布文件');
    await page.getByLabel('操作', { exact: true }).fill('核对版本和下载说明');
    await page.getByLabel('预期可见结果').fill('两个文件均列出正确版本');
    await page.evaluate(() => { window.rejectInvalidPlanOnce = true; });
    await savePlan.press('Enter');
    await page.getByRole('alert').filter({ hasText: '必交文件路径不能重复。' }).waitFor();
    expect(await files.isEditable()).toBe(true);
    expect(await page.getByRole('button', { name: '核对当前计划' }).count()).toBe(0);
    await savePlan.press('Enter');
    await page.getByRole('alert').filter({ hasText: '合成保存失败' }).waitFor();
    expect(await files.inputValue()).toBe('out/readme.md\nout/changes.md');
    const readPlan = page.getByRole('button', { name: '核对当前计划' });
    await expect.poll(() => readPlan.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await savePlan.isDisabled()).toBe(true);
    await page.evaluate(() => { window.returnWrongPlanOnce = true; });
    await readPlan.press('Enter');
    await page.getByRole('alert').filter({ hasText: '当前计划读取失败' }).waitFor();
    expect(await title.isDisabled()).toBe(true);
    expect(await title.inputValue()).toBe('手工计划');
    expect(await page.evaluate(() => window.planWrites.length)).toBe(2);
    await page.evaluate(() => window.openWorkflow('separate-plan'));
    await expect.poll(() => title.inputValue()).toBe('');
    await page.evaluate(() => window.openWorkflow('template-unavailable'));
    await page.getByRole('status').filter({ hasText: '上次保存结果尚未核对' }).waitFor();
    expect(await title.inputValue()).toBe('手工计划');
    expect(await savePlan.isDisabled()).toBe(true);
    await readPlan.press('Enter');
    await page.getByRole('status').filter({ hasText: '本次未读到已保存的计划' }).waitFor();
    await expect.poll(() => savePlan.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await savePlan.isEnabled()).toBe(true);
    expect(await title.inputValue()).toBe('手工计划');
    expect(await acceptance.inputValue()).toBe('检查两份发布文件');
    await page.evaluate(() => { window.storePlanBeforeError = true; });
    await savePlan.press('Enter');
    await page.getByRole('alert').filter({ hasText: '合成保存回执失联' }).waitFor();
    await readPlan.press('Enter');
    await page.getByText('状态：待派发', { exact: true }).waitFor();
    await page.getByRole('status').filter({ hasText: '已找到保存的计划。' }).waitFor();
    expect(await page.getByText('查看保留的计划草稿').count()).toBe(0);
    const writes = await page.evaluate(() => window.planWrites);
    expect(writes).toHaveLength(3);
    expect(writes.map(input => input.action)).toEqual(['plan', 'plan', 'plan']);
    expect(writes[2].steps[0].requiredFiles).toEqual(['out/readme.md', 'out/changes.md']);
    expect(writes[2].steps[0].executionKind).toBe('file_write');
    expect(writes[2].steps[0].acceptanceScenarios).toEqual([{
      criterion: '检查两份发布文件', input: '两个发布文件', action: '核对版本和下载说明', expected: '两个文件均列出正确版本',
    }]);
    const savedStep = page.locator('.workflow-steps > li').filter({ hasText: '手工计划' });
    await savedStep.getByText('out/readme.md', { exact: true }).waitFor();
    await savedStep.getByText('out/changes.md', { exact: true }).waitFor();
    await savedStep.getByRole('combobox', { name: /手动派发执行人/u }).selectOption('executor');
    await savedStep.getByRole('button', { name: '派发子任务', exact: true }).press('Enter');
    await savedStep.getByText('已派发', { exact: true }).waitFor();
    await page.getByText('状态：进行中', { exact: true }).waitFor();
    expect(await page.getByText('已找到保存的计划。', { exact: true }).count()).toBe(0);

    await page.evaluate(() => window.openWorkflow('externally-planned'));
    await title.fill('自己的步骤草稿');
    await planOptions.press('Enter');
    await files.fill('out/draft.md');
    await page.evaluate(() => window.openWorkflow('separate-plan'));
    await expect.poll(() => title.inputValue()).toBe('');
    await page.evaluate(() => { window.publishDifferentPlan = true; window.openWorkflow('externally-planned'); });
    await page.getByRole('heading', { name: '步骤 1 · 另一个窗口的计划', exact: true }).waitFor();
    await page.getByText('查看保留的计划草稿', { exact: true }).press('Enter');
    const previousDraft = page.getByLabel('原计划草稿');
    expect(await previousDraft.inputValue()).toContain('自己的步骤草稿');
    expect(await previousDraft.inputValue()).toContain('out/draft.md');
    await page.getByRole('button', { name: '清空计划草稿' }).press('Enter');
    const keepDraft = page.getByRole('button', { name: '保留计划草稿' });
    await expect.poll(() => keepDraft.evaluate(el => el === document.activeElement)).toBe(true);
    await keepDraft.press('Enter');
    expect(await previousDraft.inputValue()).toContain('自己的步骤草稿');
    await page.getByRole('button', { name: '清空计划草稿' }).press('Enter');
    await page.getByRole('button', { name: '确认清空' }).press('Enter');
    expect(await page.getByText('查看保留的计划草稿').count()).toBe(0);

    const workflowRegion = page.getByRole('region', { name: '目标工作流', exact: true });
    await page.evaluate(() => window.openWorkflow('slow-plan-1'));
    await page.getByText('正在读取工作流…', { exact: true }).waitFor();
    await workflowRegion.focus();
    await page.evaluate(() => window.finishSlowPlan());
    await expect.poll(() => title.evaluate(el => el === document.activeElement)).toBe(true);
    await page.evaluate(() => window.openWorkflow('slow-plan-2'));
    await page.getByText('正在读取工作流…', { exact: true }).waitFor();
    await workflowRegion.focus();
    const elsewhere = await page.evaluateHandle(() => {
      const button = document.createElement('button');
      document.body.append(button);
      button.focus();
      return button;
    });
    await page.evaluate(() => window.finishSlowPlan());
    await title.waitFor();
    expect(await elsewhere.evaluate(el => el === document.activeElement)).toBe(true);

    await page.clock.install({ time: new Date('2026-11-24T02:15:00Z') });
    await page.evaluate(() => window.openWorkflow('deadline-plan'));
    await page.waitForFunction(() => typeof window.finishDeadlinePlan === 'function');
    await workflowRegion.focus();
    await page.clock.runFor(15_000);
    await workflowRegion.getByRole('alert').getByText('读取工作流超时。可重试当前任务。').waitFor();
    const retryWorkflow = workflowRegion.getByRole('button', { name: '重新读取工作流' });
    await retryWorkflow.and(page.locator(':focus')).press('Enter');
    await title.and(page.locator(':focus')).waitFor();
    await title.fill('模板超时时继续填写');
    await page.evaluate(() => window.finishDeadlinePlan());
    await page.clock.runFor(15_000);
    await workflowRegion.getByText('模板建议暂不可用，可以手动填写计划。').waitFor();
    expect(await title.inputValue()).toBe('模板超时时继续填写');
    await title.clear();

    await page.evaluate(() => window.openWorkflow('role-picker'));
    const manual = page.getByRole('region', { name: '手动派发 · 步骤 1', exact: true });
    const manualExecutor = manual.getByRole('combobox', { name: '手动派发执行人 · 步骤 1', exact: true });
    await manualExecutor.waitFor();
    const continuation = page.getByRole('region', { name: '工作流连续推进授权', exact: true });
    const configure = continuation.getByText('配置连续推进授权', { exact: true });
    await configure.waitFor();
    const executor = continuation.getByRole('combobox', { name: '连续推进执行人 · 阶段 1', exact: true });
    const reviewer = continuation.getByRole('combobox', { name: '连续推进独立复核人 · 阶段 1', exact: true });
    const refreshStage = continuation.getByRole('button', { name: '刷新阶段状态', exact: true });
    expect(await continuation.getByRole('heading', { name: '连续推进授权', exact: true }).count()).toBe(0);
    expect(await continuation.getByText(/^尚未授权。/).isVisible()).toBe(false);
    expect(await refreshStage.isVisible()).toBe(false);
    expect(await executor.isVisible()).toBe(false);
    await configure.press('Enter');
    await executor.waitFor();
    await refreshStage.press('Enter');
    await executor.waitFor();
    await refreshStage.and(page.locator(':focus')).waitFor();
    const previewRoles = continuation.getByRole('button', { name: '预览授权范围', exact: true });
    expect(await previewRoles.isDisabled()).toBe(true);
    await reviewer.selectOption('reviewer');
    expect(await previewRoles.isEnabled()).toBe(true);
    await executor.selectOption('reviewer');
    expect(await reviewer.inputValue()).toBe('');
    expect(await previewRoles.isDisabled()).toBe(true);
    expect(await manualExecutor.inputValue()).toBe('executor');
    await reviewer.selectOption('executor');
    await previewRoles.press('Enter');
    await expect.poll(() => page.evaluate(() => window.continuationPreviewCalls)).toEqual([{
      handoffId: 'role-picker', assigneeAgentIds: { 'role-step': 'reviewer' }, reviewerAgentIds: { 'role-step': 'executor' },
    }]);

    await page.evaluate(() => window.openWorkflow('role-picker-started'));
    await continuation.getByRole('status').filter({ hasText: '请在对应工作流步骤中继续处理' }).waitFor();
    expect(await configure.count()).toBe(0);
    const review = page.getByRole('region', { name: '独立复核 · 步骤 1', exact: true });
    expect(await review.getByRole('combobox', { name: '独立复核人 · 步骤 1', exact: true }).count()).toBe(1);
    const step = review.locator('..');
    expect(await step.getByRole('heading', { name: /^步骤 1 · / }).count()).toBe(1);
    const ownerReview = step.getByText('自行复核', { exact: true });
    const note = step.getByRole('textbox', { name: '复核说明', exact: true });
    expect(await note.isVisible()).toBe(true);
    expect(await ownerReview.evaluate(summary => summary.parentElement.previousElementSibling.getAttribute('aria-label')))
      .toBe('独立复核 · 步骤 1');
    await ownerReview.press('Enter');
    expect(await note.isVisible()).toBe(false);
    await ownerReview.press('Enter');
    await note.fill('当前轮次的复核草稿');
    await ownerReview.press('Enter');
    expect(await note.isVisible()).toBe(false);
    await ownerReview.press('Enter');
    expect(await note.inputValue()).toBe('当前轮次的复核草稿');
    expect(await step.getByRole('button', { name: '前往终验确认' }).count()).toBe(0);
    await page.evaluate(() => window.openWorkflow('role-picker-renew'));
    await continuation.getByRole('button', { name: '预览并重新授权剩余阶段', exact: true }).press('Enter');
    await continuation.getByRole('button', { name: '返回当前授权状态', exact: true }).press('Enter');
    await continuation.getByRole('button', { name: '刷新阶段状态', exact: true }).and(page.locator(':focus')).waitFor();
    expect(await continuation.getByText('重新配置剩余阶段', { exact: true }).count()).toBe(0);

    await page.evaluate(() => window.openWorkflow('role-picker-return'));
    const confirmReturn = continuation.getByRole('button', { name: '确认一次性授权并启动', exact: true });
    await confirmReturn.waitFor();
    expect(await confirmReturn.isEnabled()).toBe(true);
    expect(await page.evaluate(() => window.continuationPreviewCalls.filter(call => call.handoffId === 'role-picker-return')))
      .toEqual([{ handoffId: 'role-picker-return', assigneeAgentIds: { 'role-step': 'executor' }, reviewerAgentIds: { 'role-step': 'reviewer' } }]);
    expect(await page.evaluate(() => window.continuationIssueCalls)).toEqual([]);
    await continuation.getByRole('button', { name: '返回当前授权状态', exact: true }).press('Enter');
    await continuation.getByRole('button', { name: '刷新阶段状态', exact: true }).and(page.locator(':focus')).waitFor();
    expect(await confirmReturn.count()).toBe(0);
    await page.evaluate(() => window.openWorkflow('role-picker-return-pending'));
    await continuation.getByText('核对重大变更', { exact: true }).waitFor();
    expect(await confirmReturn.count()).toBe(0);
    expect(await page.evaluate(() => window.continuationPreviewCalls.some(call => call.handoffId === 'role-picker-return-pending'))).toBe(false);

    await page.evaluate(() => window.openWorkflow('control-stale'));
    await page.waitForFunction(() => typeof window.finishStaleControlRead === 'function');
    await page.evaluate(() => window.openWorkflow('control-parent'));
    await page.waitForFunction(() => typeof window.finishInitialControlRead === 'function');
    await page.getByText('已派发的合成步骤', { exact: true }).waitFor({ timeout: 3000 });
    await page.getByText('手动提交成果', { exact: true }).waitFor();
    expect(await page.getByRole('button', { name: '提交结果供复核' }).count()).toBe(0);
    await page.getByText('员工在授权范围内启动此子任务', { exact: true }).click();
    const retry = page.getByRole('button', { name: '重新读取授权记录' });
    const preview = page.getByRole('button', { name: '预览本次授权' });
    await page.getByText('正在核对授权记录…', { exact: true }).waitFor();
    expect(await retry.isEnabled()).toBe(false);
    expect(await preview.count()).toBe(0);
    await page.evaluate(async () => {
      window.finishStaleControlRead();
      await new Promise(requestAnimationFrame);
    });
    expect(await page.getByText(/授权状态：待使用/).count()).toBe(0);
    await page.evaluate(() => window.finishInitialControlRead());
    await page.getByText('授权记录暂不可核对。', { exact: true }).waitFor();
    await retry.waitFor();
    expect(await preview.count()).toBe(0);
    await page.evaluate(() => { window.allowControlReads = true; });
    await retry.click();
    await preview.click();
    await page.getByRole('button', { name: '签发启动授权（不立即启动）' }).click();
    await retry.waitFor();
    expect(await preview.count()).toBe(0);
    await page.evaluate(() => { window.allowControlReads = true; });
    await retry.click();
    await page.getByText(/授权状态：待使用/).waitFor();
    expect(await preview.count()).toBe(0);
    expect(await page.evaluate(() => window.panelReads.filter(([method]) => method === 'issue')))
      .toEqual([['issue', 'assigned-child']]);

    await page.evaluate(() => window.openWorkflow('rework-batch'));
    const rework = page.getByRole('region', { name: '返工与复核：合成返工步骤 0' });
    await rework.getByText('本轮已结束，请查看复核结论。结束不代表审核通过。', { exact: true }).waitFor();
    const reworkReads = (id) => page.evaluate(id => window.panelReads.filter(([method, handoff]) => method.startsWith('rework-') && handoff === id), id);
    const stepIds = Array.from({ length: 12 }, (_, index) => 'rework-step-' + index);
    expect(await reworkReads('rework-batch')).toEqual([['rework-batch', 'rework-batch', stepIds]]);
    await rework.getByRole('button', { name: '刷新返工状态' }).click();
    await expect.poll(() => reworkReads('rework-batch')).toEqual([['rework-batch', 'rework-batch', stepIds], ['rework-single', 'rework-batch', stepIds[0]]]);

    await page.evaluate(() => window.openWorkflow('rework-fallback'));
    await rework.getByText('本轮已结束，请查看复核结论。结束不代表审核通过。', { exact: true }).waitFor();
    await expect.poll(() => reworkReads('rework-fallback')).toEqual([['rework-batch', 'rework-fallback', stepIds.slice(0, 2)],
      ['rework-single', 'rework-fallback', stepIds[0]], ['rework-single', 'rework-fallback', stepIds[1]]]);
  } finally { await browser.close(); }
}, 12_000);

it('keeps related workflow tasks readable and their numbers available in a narrow sidebar', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const { outputFiles } = await build({
    stdin: { contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { GoalWorkflowPanel } from './GoalWorkflowPanel.jsx';
      const handoff = { id: 'parent', cardId: 'fixture-card', snapshot: { card: { projectName: '合成项目' } } };
      const reviewer = { id: 'fixture-reviewer', name: '合成复核人', status: 'enabled', projectName: null };
      const review = { id: 'd4895819-c68d-4efa-89b3-915c772badd7', agentId: reviewer.id, cardId: handoff.cardId };
      const collection = { id: '9de6db1a-f46d-48e6-8166-e0b6e3550738', cardId: handoff.cardId };
      const workflow = { handoffId: handoff.id, status: 'active', steps: [{ id: 'step', title: '合成交付', acceptance: '核对样例',
        status: 'submitted', attempt: 2, requiredFiles: ['result.txt'], attempts: [],
        reviewAssignment: { handoffId: review.id, reviewerAgentId: reviewer.id, status: 'completed' },
        collectionAssignment: { handoffId: collection.id, status: 'pending' } },
        { id: 'unassigned', title: '待分配复核', acceptance: '核对结果', status: 'submitted', attempt: 1, requiredFiles: ['next.txt'],
          attempts: [{ attempt: 1, resultDigest: 'a'.repeat(64) }] }] };
      window.opened = [];
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
      createRoot(document.getElementById('root')).render(<aside className="detail-panel wb-ui-surface" style={{ width: 320, boxSizing: 'border-box' }}>
        <GoalWorkflowPanel adapter={{ getGoalWorkflow: async () => workflow }} handoff={handoff} agents={[reviewer]} handoffs={[review, collection]} workspaceBindingVersions={{}}
          onViewHandoff={(item, options) => window.opened.push([item.id, options.expectedAgentId ?? null])} />
      </aside>);
    `, resolveDir: client, loader: 'jsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 690 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(3500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><main class="workbench"><div id="root"></div></main>');
    for (const file of ['workbench.css', 'interface.css']) await page.addStyleTag({ content: readFileSync(path.join(client, file), 'utf8') });
    await page.addScriptTag({ content: outputFiles[0].text });
    const reviewRow = page.locator('.workflow-related-task').filter({ hasText: '独立复核任务' });
    const collectionRow = page.locator('.workflow-related-task').filter({ hasText: 'CEO 结果收集任务' });
    const reviewNumber = 'd4895819-c68d-4efa-89b3-915c772badd7';
    const collectionNumber = '9de6db1a-f46d-48e6-8166-e0b6e3550738';
    await reviewRow.getByText('复核人 · 合成复核人', { exact: true }).waitFor();
    await reviewRow.getByText('已完成', { exact: true }).waitFor();
    const assignedStep = page.locator('[data-workflow-step=step]');
    expect(await assignedStep.getByRole('combobox', { name: /独立复核人/ }).count()).toBe(0);
    expect(await reviewRow.evaluate(row => row.previousElementSibling?.getAttribute('aria-label'))).toBe('交付详情');
    const unassigned = page.locator('[data-workflow-step=unassigned]');
    const reviewerPicker = unassigned.getByRole('combobox', { name: /独立复核人/ });
    expect(await reviewerPicker.evaluate(select => select.closest('section').previousElementSibling?.getAttribute('aria-label'))).toBe('交付详情');
    await reviewerPicker.selectOption('fixture-reviewer');
    expect(await unassigned.getByRole('button', { name: '创建独立复核任务' }).isEnabled()).toBe(true);
    await collectionRow.getByText('待手动执行', { exact: true }).waitFor();
    expect(await reviewRow.getByText(reviewNumber, { exact: true }).isVisible()).toBe(false);
    expect(await collectionRow.getByText(collectionNumber, { exact: true }).isVisible()).toBe(false);
    await reviewRow.getByRole('button', { name: '查看复核任务' }).press('Enter');
    await collectionRow.getByRole('button', { name: '查看收集任务' }).press('Enter');
    expect(await page.evaluate(() => window.opened)).toEqual([[reviewNumber, 'fixture-reviewer'], [collectionNumber, null]]);
    await reviewRow.getByText('复核任务编号', { exact: true }).press('Enter');
    await reviewRow.getByText(reviewNumber, { exact: true }).waitFor();
    await reviewRow.getByRole('button', { name: '复制任务编号' }).press('Enter');
    await reviewRow.getByText('已复制。可粘贴到待办搜索。').waitFor();
    expect(await page.evaluate(() => window.copied)).toBe('任务编号：' + reviewNumber);
    await collectionRow.getByText('收集任务编号', { exact: true }).press('Enter');
    await collectionRow.getByText(collectionNumber, { exact: true }).waitFor();
    expect(await page.locator('aside').evaluate(panel => panel.scrollWidth <= panel.clientWidth + 1)).toBe(true);
  } finally { await browser.close(); }
}, 12_000);

it('recovers Owner result and review saves by receipt without replaying a timed-out write', async () => {
  const { outputFiles } = await build({
    stdin: { contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      const agent = { id: 'exec', name: '合成执行者', status: 'enabled', projectName: '合成项目' };
      const card = { id: 'card', title: '合成卡片', projectName: agent.projectName, responsibleAgentId: agent.id, metrics: [] };
      const task = (id, goal) => ({ id, goal, cardId: card.id, requestId: id + '-request', agentId: agent.id,
        createdAt: '2026-11-20T00:00:00Z', execution: { status: 'pending' }, snapshot: { version: 1, card, agent } });
      const parent = task('parent', '合成人工结果与复核');
      const child = task('child', '合成执行子任务');
      const scope = { handoffId: parent.id, status: 'active' };
      const attempt = { attempt: 1, childHandoffId: child.id, assigneeId: agent.id };
      let step = { id: 'step', title: '合成步骤', acceptance: '核对结果', status: 'dispatched', attempt: 1,
        childHandoffId: child.id, assigneeId: agent.id, attempts: [attempt] };
      const current = () => ({ ...scope, steps: [step] });
      if (!crypto.randomUUID) {
        let id = 0;
        Object.defineProperty(crypto, 'randomUUID', { value: () => '3bd3b44a-18cf-4ee4-8f03-' + String(++id).padStart(12, '0') });
      }
      window.ownerWrites = [];
      const adapter = {
        getWorkspace: async () => ({ cards: [card], agents: [agent], handoffs: [parent, child], goalWorkflowCapability: true,
          pendingDeliveryAcceptances: [], activeWorkflowSteps: [{ handoffId: parent.id, stepId: step.id, title: step.title, status: step.status,
            ...(step.status === 'dispatched' && { executionProgress: { status: child.execution.status, assigneeId: child.agentId } }) }] }),
        getNativeTextAuthorization: async () => null,
        getGoalWorkflow: async id => {
          if (window.ownerReadFailed) throw new Error('fixture read failed');
          return id === parent.id ? current() : null;
        },
        updateGoalWorkflow(input) {
          window.ownerWrites.push(input);
          if (input.action === 'submit' && window.saveOwnerResult) {
            const result = { summary: input.summary, source: 'owner' };
            step = { ...step, status: 'submitted', result, attempts: [{ ...attempt, result, resultDigest: 'a'.repeat(64), submissionSaveId: input.ownerSave.id }] };
          } else if (input.action === 'review') {
            if (window.rejectOwnerReview) throw new Error('goal-workflow-required-files-not-verified');
            const review = { note: input.note, decision: input.decision, reviewedAt: '2026-11-25T00:00:00.000Z',
              reviewedBy: { source: 'owner' }, ownerSaveId: '0bd3b44a-18cf-4ee4-8f03-000000000001' };
            step = { ...step, review, status: 'accepted', attempts: [{ ...step.attempts[0], review }] };
            return Promise.resolve(current());
          }
          return new Promise(() => {});
        },
      };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
    `, resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(3500);
    await page.route('**/*', route => route.abort());
    await page.clock.install();
    await page.setContent('<!doctype html><div id="root"></div>');
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
    const rows = page.getByRole('region', { name: '任务筛选结果' });
    const parentRow = rows.getByRole('region', { name: /^工作流待跟进/ }).locator('article').filter({ hasText: '合成人工结果与复核' });
    await parentRow.getByText('子任务待启动', { exact: true }).waitFor();
    await parentRow.getByRole('button', { name: /^查看已派发步骤/ }).press('Enter');
    await rows.getByRole('region', { name: /^待启动/ }).getByText('合成执行子任务', { exact: true }).waitFor();
    const panel = page.getByRole('region', { name: '目标工作流' });
    await panel.getByText('子任务待启动', { exact: true }).waitFor();
    await panel.getByText('打开子任务核对执行范围，再决定是否启动。', { exact: true }).waitFor();
    const openChild = panel.getByRole('button', { name: '查看子任务启动条件', exact: true });
    await openChild.and(page.locator(':focus')).press('Enter');
    await page.getByRole('heading', { name: '合成执行子任务', exact: true }).waitFor();
    await page.getByRole('button', { name: '查看执行授权', exact: true }).waitFor();
    expect(await page.evaluate(() => window.ownerWrites)).toEqual([]);
    await page.getByRole('button', { name: '返回上一个任务：合成人工结果与复核', exact: true }).press('Enter');
    await openChild.and(page.locator(':focus')).waitFor();
    const manual = panel.locator('details.workflow-manual-result > summary');
    const summary = panel.getByRole('textbox', { name: '成果说明' });
    const submit = panel.getByRole('button', { name: '提交结果供复核', exact: true });
    const reconcile = panel.getByRole('button', { name: '核对保存结果', exact: true });
    const saving = panel.getByText('正在保存结果提交…', { exact: true });
    const saveStatus = await panel.locator('.task-save-feedback[role=status]').elementHandle();
    const saveAlert = await panel.locator('.task-save-feedback[role=alert]').elementHandle();
    expect(await summary.isVisible()).toBe(false);
    await manual.press('Enter');
    await summary.fill('本轮合成结果');
    await manual.press('Enter');
    expect(await summary.isVisible()).toBe(false);
    await manual.getByText('· 有草稿', { exact: true }).waitFor();
    await manual.press('Enter');
    expect(await summary.inputValue()).toBe('本轮合成结果');
    await submit.press('Enter');
    await saving.waitFor();
    expect(await saving.evaluate((node, status) => node === status, saveStatus)).toBe(true);
    await page.clock.fastForward(15_100);
    await reconcile.and(page.locator(':focus')).waitFor();
    expect(await saveStatus.textContent()).toContain('保存结果尚未确认');
    expect(await summary.inputValue()).toBe('本轮合成结果');
    expect(await submit.isDisabled()).toBe(true);
    await page.evaluate(() => { window.ownerReadFailed = true; });
    await reconcile.press('Enter');
    await panel.getByText('暂时无法读取当前步骤，可以重新核对。', { exact: true }).waitFor();
    expect(await submit.isDisabled()).toBe(true);
    await page.evaluate(() => { window.ownerReadFailed = false; });
    await manual.press('Enter');
    expect(await summary.isVisible()).toBe(false);
    await reconcile.press('Enter');
    await submit.and(page.locator(':focus')).waitFor();
    expect(await summary.inputValue()).toBe('本轮合成结果');
    expect(await page.evaluate(() => window.ownerWrites.length)).toBe(1);

    await page.evaluate(() => { window.saveOwnerResult = true; });
    await submit.press('Enter');
    await saving.waitFor();
    await page.clock.fastForward(15_100);
    await reconcile.press('Enter');
    const ownerReview = panel.locator('.workflow-owner-review > summary');
    await ownerReview.and(page.locator(':focus')).waitFor();
    const resultReceipt = panel.getByText('第 1 轮成果已提交，等待复核。', { exact: true });
    await resultReceipt.waitFor();
    expect(await resultReceipt.evaluate((node, status) => node === status, saveStatus)).toBe(true);
    await parentRow.getByText('交付待复核', { exact: true }).waitFor();
    const reviewStep = page.getByRole('region', { name: '当前任务进展' }).getByRole('button', { name: '查看待复核步骤', exact: true });
    await reviewStep.press('Enter');
    await ownerReview.and(page.locator(':focus')).waitFor();
    expect(await panel.locator('details.workflow-step-criteria').evaluate(details => details.open)).toBe(true);
    if (!await ownerReview.evaluate(summary => summary.parentElement.open)) await ownerReview.press('Enter');
    const note = panel.getByRole('textbox', { name: '复核说明' });
    const review = panel.getByRole('button', { name: '记录复核通过', exact: true });
    await note.fill('合成复核说明');
    await page.evaluate(() => { window.rejectOwnerReview = true; });
    await review.press('Enter');
    const filesRequired = panel.getByRole('alert').filter({ hasText: '必交文件尚未核验。请核对本轮文件后再记录通过。' });
    await filesRequired.waitFor();
    expect(await filesRequired.evaluate((node, alert) => node === alert, saveAlert)).toBe(true);
    await review.and(page.locator(':focus')).waitFor();
    expect(await note.inputValue()).toBe('合成复核说明');
    await page.evaluate(() => { window.rejectOwnerReview = false; });
    await review.press('Enter');
    await reconcile.waitFor();
    await reconcile.press('Enter');
    await panel.getByText('当前步骤已有变化。请核对最新轮次和记录。', { exact: true }).waitFor();
    expect(await panel.getByText('已核对第 1 轮人工复核回执。', { exact: true }).count()).toBe(0);
    const writes = await page.evaluate(() => window.ownerWrites);
    expect(writes.map(write => write.action)).toEqual(['submit', 'submit', 'review', 'review']);
    expect(new Set(writes.map(write => write.ownerSave.id)).size).toBe(4);
    expect(writes[3].ownerSave.binding).toMatchObject({ childHandoffId: 'child', attempt: 1, resultDigest: 'a'.repeat(64) });
  } finally { await browser.close(); }
}, 18_000);

it('reconciles an uncertain collection create before opening the saved task or retrying', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const { outputFiles } = await build({
    stdin: { contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { GoalWorkflowPanel } from './GoalWorkflowPanel.jsx';
      const handoff = { id: 'parent', cardId: 'fixture-card', execution: { status: 'completed' }, snapshot: { card: {} } };
      const child = { id: 'child', cardId: handoff.cardId, agentId: 'fixture-executor',
        execution: { status: 'completed', requestId: 'result-request', sessionId: 'result-session', result: { summary: '合成结果' } } };
      const step = { id: 'step', title: '合成步骤', acceptance: '可核对', status: 'dispatched', attempt: 2,
        childHandoffId: child.id, assigneeId: child.agentId, attempts: [{ attempt: 2, childHandoffId: child.id, assigneeId: child.agentId }] };
      const collectionAssignment = { handoffId: 'collection', coordinatorAgentId: 'fixture-ceo', status: 'pending', attempt: 2 };
      window.collectionWrites = [];
      window.collectionOpens = [];
      window.resultWrites = [];
      const adapter = {
        async getGoalWorkflow() {
          if (window.collectionRead === 'offline') throw new Error('fixture read failed');
          return { handoffId: handoff.id, status: 'active', steps: [window.collectionRead === 'found' ? { ...step, collectionAssignment } : step] };
        },
        createGoalWorkflowCollectionHandoff(input) {
          window.collectionWrites.push(input);
          return new Promise(() => {});
        },
      };
      const root = createRoot(document.getElementById('root'));
      window.renderResultStep = stepFocus => root.render(<GoalWorkflowPanel adapter={adapter} handoff={handoff} agents={[]} handoffs={[child]} workspaceBindingVersions={{}}
        stepFocus={stepFocus} onFocusDeliveryReceipt={target => target.focus()}
        onAction={input => window.resultWrites.push(input)}
        onViewHandoff={(task, { expectedCardId, expectedAgentId, trigger, openDeliverables, sourceTaskAction }) => openDeliverables
          ? window.resultOpen = { id: task.id, expectedCardId, expectedAgentId, sourceTaskAction }
          : window.collectionOpens.push([task.id, expectedCardId, expectedAgentId, trigger.textContent])} />);
      window.renderResultStep(null);
    `, resolveDir: client, loader: 'jsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(3500);
    await page.route('**/*', route => route.abort());
    await page.clock.install();
    await page.setContent('<!doctype html><main class="workbench"><div id="root"></div></main>');
    await page.addScriptTag({ content: outputFiles[0].text });
    const create = page.getByRole('button', { name: '创建 CEO 结果收集任务', exact: true });
    await create.waitFor();
    await page.getByText('CEO 已完成本次协调。目标仍在进行，请按下方步骤跟进交付和验收。', { exact: true }).waitFor();
    const workflow = page.getByRole('region', { name: '目标工作流', exact: true });
    await workflow.focus();
    await page.evaluate(() => window.renderResultStep({ stepId: 'step', sourceResultId: 'old-child' }));
    const resultActions = workflow.getByRole('region', { name: '本轮成果 · 步骤 1', exact: true });
    const viewResult = resultActions.getByRole('button', { name: '查看本轮成果', exact: true });
    await viewResult.and(page.locator(':focus')).press('Enter');
    expect(await workflow.locator('.workflow-step-criteria').getAttribute('open')).not.toBeNull();
    expect(await page.evaluate(() => ({ open: window.resultOpen, writes: window.resultWrites }))).toEqual({
      open: { id: 'child', expectedCardId: 'fixture-card', expectedAgentId: 'fixture-executor',
        sourceTaskAction: { handoffId: 'child', requestId: 'result-request', sessionId: 'result-session' } },
      writes: [],
    });
    expect(await resultActions.getByRole('button', { name: '提交原成果供复核', exact: true }).isEnabled()).toBe(true);
    const check = page.getByRole('button', { name: '核对收集任务', exact: true });
    const unconfirmed = page.getByText('上次创建结果尚未确认，请先核对当前步骤。', { exact: true });
    const open = page.getByRole('button', { name: '读取收集任务详情', exact: true });
    await create.press('Enter');
    await page.getByText('正在创建收集任务…', { exact: true }).waitFor();
    expect(await check.isDisabled()).toBe(true);
    await page.clock.fastForward(15_100);
    await unconfirmed.waitFor();
    await check.and(page.locator(':focus')).waitFor();
    await page.evaluate(() => { window.collectionRead = 'offline'; });
    await check.press('Enter');
    await unconfirmed.waitFor();
    expect(await create.count()).toBe(0);

    await page.evaluate(() => { window.collectionRead = 'missing'; });
    await check.press('Enter');
    await page.getByText('本轮尚未关联收集任务，可以创建。', { exact: true }).waitFor();
    await create.and(page.locator(':focus')).waitFor();
    expect(await page.evaluate(() => window.collectionWrites)).toEqual([{ handoffId: 'parent', stepId: 'step' }]);

    await create.press('Enter');
    await page.getByText('正在创建收集任务…', { exact: true }).waitFor();
    await page.clock.fastForward(15_100);
    await unconfirmed.waitFor();
    await page.evaluate(() => { window.collectionRead = 'found'; });
    await check.press('Enter');
    await open.and(page.locator(':focus')).waitFor();
    expect(await create.count()).toBe(0);
    expect(await page.evaluate(() => ({ writes: window.collectionWrites.length, opens: window.collectionOpens }))).toEqual({ writes: 2, opens: [] });
    await open.press('Enter');
    expect(await page.evaluate(() => window.collectionOpens)).toEqual([['collection', 'fixture-card', 'fixture-ceo', '读取收集任务详情']]);
  } finally { await browser.close(); }
}, 15_000);

it('returns from workflow child tasks to the actual opener even when it was not focused', async () => {
  const client = fileURLToPath(new URL('../src/client/', import.meta.url));
  const { outputFiles } = await build({
    stdin: { contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Workbench } from './Workbench.jsx';
      const agent = { id: 'exec', name: '合成执行者', status: 'enabled', projectName: '合成项目' };
      const reviewer = { ...agent, id: 'reviewer', name: '合成复核人' };
      const card = { id: 'fixture-card', title: '合成项目卡', projectName: agent.projectName, responsibleAgentId: agent.id, metrics: [] };
      const task = (id, goal, owner = agent) => ({ id, goal, cardId: card.id, requestId: id + '-request', agentId: owner.id,
        createdAt: '2026-11-20T00:00:00Z', execution: { status: 'pending' }, snapshot: { version: 1, card, agent: owner } });
      const parent = task('parent', '合成父交付');
      const todoReview = task('todo-review', '合成待办复核');
      const child = task('child', '合成执行子任务');
      const review = task('review', '合成独立复核', reviewer);
      const retryReview = { ...task('retry-review', '合成再次独立复核', reviewer),
        execution: { status: 'pending', sessionId: 'new-review-session', requestId: 'new-review-request' } };
      const collector = task('collector', '合成结果收集');
      const rework = task('rework', '合成返工复核', reviewer);
      const tasks = [parent, child, review, collector, rework, todoReview];
      const currentDigest = 'b'.repeat(64);
      const step = (id, title, fields) => ({ id, title, status: 'accepted', attempt: 1, acceptance: '核对合成结果', attempts: [], ...fields });
      const workflow = { handoffId: parent.id, status: 'active', steps: [
        step('dispatch', '已派发', { status: 'dispatched', childHandoffId: child.id, assigneeId: agent.id }),
        step('review', '复核交付', { reviewAssignment: { handoffId: review.id, reviewerAgentId: reviewer.id, status: 'pending' } }),
        step('collect', '收集交付', { collectionAssignment: { handoffId: collector.id, status: 'pending' } }),
        step('rework', '复核返工', { executionKind: 'file_write', requiredFiles: ['delivery.txt'] }),
        step('retry-review', '再次复核', { status: 'submitted', attempt: 2, attempts: [{ attempt: 2, resultDigest: currentDigest }],
          reviewAssignment: { handoffId: retryReview.id, reviewerAgentId: reviewer.id, status: 'pending',
            attempt: 2, reviewRound: 2, resultDigest: currentDigest, ...retryReview.execution } }),
        step('stale-review', '旧成果复核', { status: 'submitted', attempt: 2, attempts: [{ attempt: 2, resultDigest: currentDigest }],
          reviewAssignment: { handoffId: 'stale-review', reviewerAgentId: reviewer.id, status: 'pending',
            attempt: 2, reviewRound: 2, resultDigest: 'a'.repeat(64) } }),
      ] };
      const childWorkflow = { handoffId: child.id, status: 'child', parentHandoffId: parent.id,
        taskRelation: { role: 'executor', stepId: 'dispatch', stepTitle: '已派发', attempt: 1 }, steps: [] };
      const decision = { decisionId: 'synthetic-source-decision', rootHandoffId: parent.id, handoffId: child.id,
        question: '核对合成子任务结果', waitState: 'result-unknown', status: 'pending_user', answerReady: false, version: 1 };
      window.fileInspectionReads = 0;
      window.retryReviewReads = 0;
      const adapter = {
        getWorkspace: async () => ({ cards: [card], agents: [agent, reviewer], handoffs: tasks.filter(task => task.id !== collector.id),
          goalWorkflowCapability: true, taskWorkspaceBindingCapability: true, workflowDecisions: [decision],
          activeWorkflowSteps: [{ handoffId: todoReview.id, stepId: 'retry-review', status: 'submitted', title: '再次复核', attempt: 2 }] }),
        getHandoff: async id => id === retryReview.id ? (++window.retryReviewReads === 1
          ? { ...retryReview, execution: { ...retryReview.execution, requestId: 'old-review-request' } } : retryReview)
          : tasks.find(item => item.id === id),
        inspectTaskDeliverables: async () => { window.fileInspectionReads++; throw new Error('Unexpected inspection'); },
        getGoalWorkflow: async id => id === parent.id ? workflow : id === todoReview.id ? { ...workflow, handoffId: id,
          steps: window.todoReviewUnassigned ? workflow.steps.map(item => item.id === 'retry-review'
            ? { ...item, reviewAssignment: null } : item) : workflow.steps,
        } : id === child.id ? childWorkflow : null,
        getGoalWorkflowContinuation: async id => id === parent.id ? { status: 'unknown-result', decisions: [decision],
          dispatches: 1, maxDispatches: 2, modelRequests: 1, maxModelRequests: 3 } : null,
        listCardLinks: async () => ({ links: [] }),
        getRecoveredReviewReworkState: async ({ stepId }) => ({ receipt: stepId === 'rework' ? {
          receiptId: 'rework-receipt', status: 'finished', binding: { participants: { reviewer: { agentId: reviewer.id } } },
          tasks: [{ handoffId: rework.id, role: 'reviewer', status: 'completed' }],
        } : null }),
      };
      for (const name of ['previewRecoveredReviewRework', 'approveRecoveredReviewRework', 'reserveRecoveredReviewRework',
        'previewRecoveredReviewReworkActivation', 'activateRecoveredReviewRework', 'revokeRecoveredReviewRework'])
        adapter[name] = async () => { throw new Error('Unexpected write'); };
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} />);
    `, resolveDir: client, loader: 'jsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 690 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(3500);
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><div id="root"></div>');
    for (const file of ['workbench.css', 'interface.css']) await page.addStyleTag({ content: readFileSync(path.join(client, file), 'utf8') });
    await page.addStyleTag({ content: 'html, body, #root { height: 100%; margin: 0; }' });
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).press('Enter');
    const decisions = page.getByRole('region', { name: '需要你决定' });
    const hostLayout = await page.addStyleTag({ content: 'body { overflow: auto; } #root { height: calc(100% + 240px); }' });
    const reviewFromTodo = page.getByRole('region', { name: '任务筛选结果' })
      .getByRole('button', { name: '查看待复核步骤：合成待办复核', exact: true });
    const backToTodo = page.getByRole('button', { name: '返回待办', exact: true });
    for (const width of [1440, 940, 720]) {
      await page.setViewportSize({ width, height: 690 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await reviewFromTodo.press('Enter');
      const target = page.getByRole('button', { name: '查看本次复核任务', exact: true });
      await target.and(page.locator(':focus')).waitFor();
      const positions = await backToTodo.evaluate(button => {
        const panel = button.closest('.detail-panel');
        const visible = element => {
          const box = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        };
        return { page: window.scrollY, workbench: panel.closest('.workbench').scrollTop,
          step: visible(document.activeElement), back: visible(button) };
      });
      expect(positions, `${width}px viewport`).toMatchObject({ page: 0, workbench: 0, step: true });
      if (width === 720) {
        await backToTodo.evaluate(button => { button.closest('.detail-panel').scrollTop = 0; });
      } else {
        expect(positions.back, `${width}px pinned return control`).toBe(true);
      }
      expect(await backToTodo.evaluate(button => {
        const box = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
      })).toBe(true);
      await backToTodo.press('Enter');
      await reviewFromTodo.and(page.locator(':focus')).waitFor();
      expect(await reviewFromTodo.evaluate(button => [window.scrollY, button.closest('.workbench').scrollTop])).toEqual([0, 0]);
    }
    await page.evaluate(() => { window.todoReviewUnassigned = true; });
    await reviewFromTodo.press('Enter');
    const unassignedReviewer = page.getByRole('combobox', { name: '独立复核人 · 步骤 5', exact: true });
    await expectFocusInView(unassignedReviewer);
    expect(await unassignedReviewer.inputValue()).toBe('');
    await backToTodo.press('Enter');
    await hostLayout.evaluate(style => style.remove());
    await decisions.getByRole('button', { name: '查看主任务：合成父交付', exact: true }).press('Enter');
    const source = page.getByRole('region', { name: '目标工作流', exact: true });
    await source.getByRole('button', { name: '读取收集任务详情', exact: true }).waitFor();
    const retryReviewStep = source.locator('[data-workflow-step=retry-review]');
    const retryReviewButton = retryReviewStep.getByRole('button', { name: '查看本次复核任务', exact: true });
    await retryReviewButton.press('Enter');
    await page.getByText('来源任务的原执行请求或会话已变化。请刷新工作台后再核对。', { exact: true }).waitFor();
    expect(await page.getByRole('heading', { name: '合成再次独立复核', exact: true }).count()).toBe(0);
    await retryReviewButton.press('Enter');
    await page.getByRole('heading', { name: '合成再次独立复核', exact: true }).waitFor();
    await page.getByRole('button', { name: '返回上一个任务：合成父交付', exact: true }).press('Enter');
    await retryReviewButton.and(page.locator(':focus')).waitFor();
    expect(await retryReviewStep.getByText('第 2 次复核', { exact: true }).count()).toBe(1);
    expect(await source.locator('[data-workflow-step=stale-review]').getByRole('button', { name: '查看本次复核任务' }).count()).toBe(0);
    expect(await page.evaluate(() => window.retryReviewReads)).toBe(2);
    const links = [
      [source.getByRole('button', { name: '查看已派发子任务', exact: true }), '合成执行子任务'],
      [source.getByRole('button', { name: '查看复核任务', exact: true }), '合成独立复核'],
      [source.getByRole('button', { name: /^(读取收集任务详情|查看收集任务)$/ }), '合成结果收集'],
      [source.getByRole('region', { name: '返工与复核：复核返工', exact: true }).getByRole('button', { name: '查看任务', exact: true }), '合成返工复核'],
    ];
    for (const [trigger, title] of links) {
      await page.getByRole('button', { name: '返回待办', exact: true }).focus();
      await trigger.dispatchEvent('click');
      await page.getByRole('heading', { name: title, exact: true }).waitFor();
      await page.getByRole('button', { name: '返回上一个任务：合成父交付', exact: true }).press('Enter');
      await expect.poll(() => trigger.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return element === document.activeElement && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })).toBe(true);
    }
    const sourceFiles = source.getByRole('button', { name: '打开执行任务的成果与差异', exact: true });
    await sourceFiles.press('Enter');
    const files = page.locator('#task-diagnostic-deliverables-child').getByRole('region', { name: '工作区成果文件与差异' });
    const fileHeading = files.getByRole('heading', { name: '成果文件与实际改动', exact: true });
    const listButton = files.getByRole('button', { name: '查看变更文件', exact: true });
    await fileHeading.and(page.locator(':focus')).waitFor({ timeout: 1800 });
    for (const element of [fileHeading, listButton]) {
      expect(await element.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      })).toBe(true);
    }
    await page.keyboard.press('Tab');
    await listButton.and(page.locator(':focus')).waitFor();
    expect(await page.evaluate(() => window.fileInspectionReads)).toBe(0);
    await page.getByRole('button', { name: '返回上一个任务：合成父交付', exact: true }).press('Enter');
    await sourceFiles.and(page.locator(':focus')).waitFor();
    await links[0][0].press('Enter');
    const childRow = page.locator('.current-task-record');
    const childDiagnostics = childRow.locator('.task-diagnostics');
    await childDiagnostics.locator(':scope > summary').press('Enter');
    const opener = childDiagnostics.getByRole('button', { name: '查看原工作流与验收证据', exact: true });
    await page.getByRole('button', { name: '返回待办', exact: true }).focus();
    await opener.dispatchEvent('click');
    const originatingStep = page.getByRole('heading', { name: '步骤 1 · 已派发', exact: true });
    await originatingStep.and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: '返回上一个任务：合成执行子任务', exact: true }).press('Enter');
    await opener.and(page.locator(':focus')).waitFor();

    await page.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    const sourceButton = decisions.getByRole('button', { name: '打开来源任务：合成执行子任务', exact: true });
    await sourceButton.press('Enter');
    const recovery = page.locator('#task-diagnostic-recovery-child');
    await recovery.locator(':scope > summary').and(page.locator(':focus')).waitFor();
    expect(await recovery.getAttribute('open')).not.toBeNull();
    const childWorkflowPanel = page.locator('#task-diagnostic-workflow-child');
    await childWorkflowPanel.getByText('工作流子任务 · 已派发', { exact: true }).waitFor();
    const parentShortcut = childWorkflowPanel.getByRole('button', { name: '返回主任务', exact: true });
    await parentShortcut.press('Enter');
    await page.getByRole('heading', { name: '合成父交付', exact: true }).waitFor();
    await originatingStep.and(page.locator(':focus')).waitFor();
    expect(await originatingStep.evaluate(element => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    })).toBe(true);
    await page.getByRole('button', { name: '返回上一个任务：合成执行子任务', exact: true }).press('Enter');
    await parentShortcut.and(page.locator(':focus')).waitFor();
    expect(await page.evaluate(() => window.fileInspectionReads)).toBe(0);
    await page.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await sourceButton.and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: /^全部任务/ }).press('Enter');
    const results = page.getByRole('region', { name: '任务筛选结果' });
    await results.getByRole('button', { name: '打开来源任务：合成父交付', exact: true }).press('Enter');
    await recovery.locator(':scope > summary').and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await decisions.getByRole('button', { name: '查看主任务：合成父交付', exact: true }).press('Enter');
    const decisionCard = page.locator('#task-diagnostic-workflow-parent').getByRole('region', { name: '工作流待决策' });
    const verifySource = decisionCard.getByRole('button', { name: '打开来源任务', exact: true });
    await verifySource.waitFor();
    expect(await decisionCard.getByRole('button', { name: '等待本轮状态', exact: true }).count()).toBe(0);
    expect(await verifySource.evaluate(control => {
      const card = control.closest('article');
      const status = card.querySelector('[role="note"]');
      const bindings = card.querySelector('details:last-child');
      return status.offsetTop < control.offsetTop && control.offsetTop < bindings.offsetTop
        && card.scrollWidth <= card.clientWidth + 1;
    })).toBe(true);
    await verifySource.press('Enter');
    await recovery.locator(':scope > summary').and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: '返回上一个任务：合成父交付', exact: true }).press('Enter');
    await verifySource.and(page.locator(':focus')).waitFor();
  } finally { await browser.close(); }
}, 14000);

it('wraps long review criteria inside a narrow task sidebar and keeps the report reachable by keyboard', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { WorkflowReviewChecks } from './TaskDeliverablesPanel.jsx';
        const digest = 'e'.repeat(64);
        const check = { itemId: 'fixture', criterion: '核对合成配置包的初次交付、独立退回、一次修订和最终受测文件指纹。'.repeat(4),
          status: 'pending_verification', method: 'run', fileVersion: 'f'.repeat(40), evidence: '原报告可回查',
          runEvidence: { status: 'failed', reference: 'run-before.json', logDigest: digest } };
        createRoot(document.getElementById('root')).render(<aside className="detail-panel wb-ui-surface" style={{ width: 320, boxSizing: 'border-box' }}>
          <details className="handoff-row" open>
            <summary><b>合成交付</b><span>执行者 · 2026-11-21</span><span className="status-pill">已完成</span></summary>
            <div className="handoff-snapshot team-workflow-details">
              <WorkflowReviewChecks review={{ resultDigest: digest, checks: [check] }} statusText={() => '待核验'}
                onPreviewFile={async () => ({ status: 'verified', file: { status: 'verified', digest, preview: '首轮合成报告', localTestEvidence: { source: {}, groups: [], exitCode: 1 } } })} />
            </div>
          </details>
        </aside>);
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'), loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent('<!doctype html><main class="workbench"><div id="root"></div></main>');
    for (const file of ['workbench.css', 'interface.css']) {
      await page.addStyleTag({ content: readFileSync(new URL('../src/client/' + file, import.meta.url), 'utf8') });
    }
    await page.addScriptTag({ content: outputFiles[0].text });
    const criterion = page.locator('.workflow-review-results > li > details > summary');
    await criterion.press('Enter');
    const preview = page.getByRole('button', { name: '在绑定工作区预览运行记录：run-before.json' });
    await preview.press('Enter');
    await page.getByText('当前日志与登记指纹一致。', { exact: true }).waitFor();
    await page.getByText('本地检查报告 · 离线 · 记录退出失败', { exact: true }).waitFor();
    const original = page.getByText('查看原始报告（只读）', { exact: true });
    const report = page.getByLabel('文件内容：run-before.json', { exact: true });
    expect(await report.isVisible()).toBe(false);
    await original.press('Enter');
    expect(await report.innerText()).toBe('首轮合成报告');
    await original.press('Enter');
    expect(await report.isVisible()).toBe(false);
    expect(await original.evaluate(element => element === document.activeElement)).toBe(true);
    expect(await criterion.evaluate(summary => {
      const bounds = summary.getBoundingClientRect();
      const contents = document.createRange();
      contents.selectNodeContents(summary);
      return {
        fits: [...contents.getClientRects()].every(rect => rect.right <= bounds.right + 1),
        sidebarFits: summary.closest('aside').scrollWidth <= summary.closest('aside').clientWidth + 1,
        handoffGrid: getComputedStyle(summary.closest('.handoff-row').firstElementChild).display === 'grid',
      };
    })).toEqual({ fits: true, sidebarFits: true, handoffGrid: true });
  } finally { await browser.close(); }
}, 12_000);

async function withWorkflowDeliveryFixture(run) {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { Workbench } from './Workbench.jsx';

        const agent = { id: 'fixture-agent', name: '合成执行者', status: 'enabled', projectName: '合成项目' };
        const card = { id: 'fixture-card', title: '合成项目卡', projectName: agent.projectName, responsibleAgentId: agent.id, metrics: [] };
        const acceptanceScenario = window.acceptanceScenario;
        const task = { id: 'fixture-task', requestId: 'fixture-request', goal: '合成交付任务', cardId: card.id, agentId: agent.id,
          createdAt: '2026-11-20T00:00:00.000Z', execution: { status: acceptanceScenario ? 'completed' : 'pending' },
          snapshot: { version: 1, card, agent } };
        const skippedRunScenario = acceptanceScenario === 'skipped-run-evidence';
        const review = { decision: 'accept', reviewedAt: '2026-11-20T00:00:00.000Z', checks: [],
          note: '本轮合成核对说明。'.repeat(24) };
        const result = { summary: '合成交付结果。'.repeat(24) + '\\n原始结果末尾' };
        const attempt = { attempt: 3, resultDigest: 'a'.repeat(64), result, review };
        const firstResult = '1'.repeat(64);
        const reportDigest = 'b'.repeat(64);
        const check = { itemId: 'fixture-check', criterion: '第 1 轮真实运行记录', status: 'pending_verification',
          evidence: '已登记原始报告', method: 'run', fileVersion: 'f'.repeat(40),
          runEvidence: { status: 'failed', reference: 'round-one.json', logDigest: reportDigest } };
        const priorReport = { ...check, runEvidence: { ...check.runEvidence, reference: 'round-two.json' } };
        const currentReport = { ...check, runEvidence: { ...check.runEvidence, reference: 'round-three.json', status: 'passed' } };
        if (skippedRunScenario) Object.assign(review, { attempt: 3, resultDigest: attempt.resultDigest,
          checks: [{ itemId: check.itemId, criterion: check.criterion, status: 'passed', method: 'static', evidence: '静态核对通过',
            runEvidence: { status: 'skipped' } }],
          history: [{ attempt: 3, resultDigest: attempt.resultDigest, decision: 'pending_verification', checks: [currentReport] }] });
        const historyChild = { ...task, id: 'fixture-history-child', requestId: 'fixture-history-child-request', goal: '第一轮合成子任务' };
        const first = { attempt: 1, resultDigest: firstResult, status: 'rework', result: { summary: '第一轮成果。'.repeat(20) + '\\n第一轮原文末尾' },
          ...(acceptanceScenario === 'dispatch-lost' ? { childHandoffId: historyChild.id } : {}),
          review: { attempt: 1, resultDigest: firstResult, decision: 'rework', checks: [], history: [
            { attempt: 1, resultDigest: firstResult, decision: 'rework', checks: [check] },
            { attempt: 1, resultDigest: '9'.repeat(64), decision: 'rework',
              checks: [{ ...check, runEvidence: { ...check.runEvidence, reference: 'mismatched.json' } }] },
          ] } };
        const hasHistoricalFiles = acceptanceScenario === 'historical-files';
        const secondResult = '2'.repeat(64);
        const historicalReport = '.work/dsh-workbench-test-evidence/run-abc123/run.json';
        const narrowHistoricalReport = '.work/dsh-workbench-test-evidence/run-narrow/run.json';
        const second = { attempt: 2, resultDigest: secondResult, status: 'rework',
          result: { summary: '第二轮成果。'.repeat(20) + '\\n第二轮原文末尾' }, review: { decision: 'rework', checks: [] },
          ...(hasHistoricalFiles ? { childHandoffId: historyChild.id, review: { attempt: 2, resultDigest: secondResult, decision: 'rework',
            checks: [{ ...check, runEvidence: { ...check.runEvidence, reference: narrowHistoricalReport, logDigest: 'c'.repeat(64) } }],
            history: [{ attempt: 2, resultDigest: secondResult, decision: 'pending_verification',
              checks: [{ ...check, runEvidence: { ...check.runEvidence, reference: historicalReport } }] }] } } : {}),
          ...(skippedRunScenario ? { review: { attempt: 2, resultDigest: secondResult, decision: 'rework',
            checks: [{ itemId: check.itemId, criterion: check.criterion, status: 'rework', method: 'static', evidence: '静态核对退回',
              runEvidence: { status: 'not_run' } }],
            history: [{ attempt: 2, resultDigest: secondResult, decision: 'pending_verification', checks: [priorReport] }] } } : {}) };
        const reviewScenario = acceptanceScenario?.startsWith('review-');
        const ownerReviewScenario = acceptanceScenario?.startsWith('review-owner-');
        if ((ownerReviewScenario || acceptanceScenario === 'review-no-eligible') && !crypto.randomUUID) {
          Object.defineProperty(crypto, 'randomUUID', { value: () => '3bd3b44a-18cf-4ee4-8f03-000000000001' });
        }
        const dispatchScenario = acceptanceScenario?.startsWith('dispatch-');
        const reworkScenario = acceptanceScenario?.startsWith('rework-link-');
        const acceptedNavigation = acceptanceScenario === 'accepted-navigation';
        const hasAcceptedOriginals = acceptedNavigation || acceptanceScenario === 'accepted-originals';
        const acceptedReport = '.work/dsh-workbench-test-evidence/run-third1/run.json';
        const hasTwoFiles = hasHistoricalFiles || hasAcceptedOriginals || acceptanceScenario === 'two-file-acceptance';
        if (hasAcceptedOriginals) Object.assign(review, { attempt: 3, resultDigest: attempt.resultDigest,
          checks: [{ ...check, runEvidence: { ...check.runEvidence, reference: acceptedReport, status: 'passed' } }] });
         const hasDeliveryFile = hasTwoFiles || reworkScenario || ['stale-file', 'unbound-file', 'no-file-preview', 'review-owner-files'].includes(acceptanceScenario);
        const child = { ...task, id: 'fixture-child', goal: '合成交付文件', ...(dispatchScenario ? { execution: { status: 'pending' } } : {}) };
        if (ownerReviewScenario || skippedRunScenario || hasAcceptedOriginals) attempt.childHandoffId = child.id;
        const reviewer = { ...agent, id: 'fixture-reviewer', name: '合成复核者' };
        const reviewTask = { ...task, id: 'fixture-review-task', requestId: 'fixture-review-request', agentId: reviewer.id,
          goal: '本轮合成复核任务', execution: { status: 'pending' }, snapshot: { ...task.snapshot, agent: reviewer } };
        const reworkTask = { ...reviewTask, id: 'fixture-rework-task', goal: '回执绑定的合成返工复核',
          agentId: acceptanceScenario === 'rework-link-mismatch' ? agent.id : reviewer.id };
        const step = { id: 'fixture-step', title: '核对交付', acceptance: '记录回执', attempt: 3,
          status: 'accepted', result, review, attempts: [first, second, attempt],
          ...(skippedRunScenario ? { childHandoffId: child.id, acceptanceItems: [{ id: check.itemId, criterion: check.criterion,
            scenario: { input: '合成文件', action: '运行核对', expected: '通过' } }] } : {}),
          ...(hasDeliveryFile ? { childHandoffId: child.id, requiredFiles: hasTwoFiles ? ['delivery.txt', 'report.txt'] : ['delivery.txt'] } : {}) };
        const another = { ...step, id: 'other-step', title: '核对另一份成果', attempt: 1,
          attempts: [{ ...attempt, attempt: 1, resultDigest: 'c'.repeat(64) }] };
        const followup = acceptanceScenario === 'review-owner-next-plan'
          ? [{ id: 'next-plan', title: '整理复核记录', acceptance: '交出核对清单', attempt: 0, status: 'planned' }]
          : acceptanceScenario === 'review-owner-next-acceptance' ? [another] : [];
        const fromArchive = acceptanceScenario?.startsWith('archive-multiple');
        const returnScenario = acceptanceScenario?.startsWith('return-delivery');
        const isMultiple = acceptanceScenario === 'multiple' || fromArchive || returnScenario;
        if (returnScenario) {
          step.executionKind = another.executionKind = 'local_text';
          review.reviewedBy = { source: 'agent' };
          for (const delivery of [first.result, second.result, result]) {
            delivery.source = 'workbench_execution';
            delivery.submittedBy = { source: 'workflow-continuation', grantId: 'fixture-grant' };
          }
          attempt.status = another.attempts[0].status = 'accepted';
          if (acceptanceScenario === 'return-delivery-signed') another.attempts[0].deliveryAcceptance = {
            acceptedAt: '2026-11-20T00:02:00.000Z', resultDigest: another.attempts[0].resultDigest,
          };
        }
        const alreadyAccepted = { ...step, attempts: [first, second, { ...attempt,
          deliveryAcceptance: { acceptedAt: '2026-11-20T00:01:00.000Z', resultDigest: attempt.resultDigest, note: '其他窗口已接受',
            ...(hasAcceptedOriginals ? { fileEvidence: { revision: 1, files: ['delivery.txt', 'report.txt']
              .map(path => ({ path, digest: '1'.repeat(64) })) } } : {}) } }] };
        const submitted = { ...step, status: 'submitted', assigneeId: agent.id, childHandoffId: child.id, review: null };
        const rework = { ...step, status: 'rework', attempt: 2, assigneeId: agent.id, attempts: [first, second] };
        const workflow = dispatchScenario ? { status: 'active', handoffId: task.id, steps: [rework] }
          : reviewScenario ? { status: 'active', handoffId: task.id, steps: [submitted, ...followup] } : { status: 'complete', handoffId: task.id,
          steps: isMultiple ? [step, another] : [acceptanceScenario === 'already-accepted' || hasAcceptedOriginals ? alreadyAccepted : step] };
        const pending = (reviewScenario || dispatchScenario || acceptedNavigation ? [] : [step, ...(isMultiple ? [another] : [])]).map(item => ({
          handoffId: task.id, stepId:item.id, stepTitle: item.title,
          attempt: acceptanceScenario === 'changed' ? item.attempt - 1 : item.attempt,
        }));
        let savedWorkflow = workflow;
        let writeCount = 0;
        window.deliveryWrites = () => writeCount;
        window.deliveryReturns = [];
        window.reviewWrites = [];
        window.dispatchWrites = [];
        window.reviewDetailReads = [];
        window.fixture = { reads: 0, accepted: null, inspected: [], archives: [] };
        window.workspaceBindingReads = [];
        window.workspaceReads = { overview: 0, full: 0, details: [], handoffs: [] };
        const compact = window.useCompactTodo;
        const olderDeliveries = acceptedNavigation ? Array.from({ length: 8 }, (_, index) => ({
          ...task, id: 'fixture-older-' + index, goal: '合成历史交付 ' + (index + 1),
          cardId: index === 0 ? 'fixture-removed-card' : task.cardId,
        })) : [];
        const tasks = [...(hasDeliveryFile || reviewScenario || skippedRunScenario ? [task, child]
          : acceptanceScenario === 'dispatch-lost' ? [task, historyChild] : [task]), ...olderDeliveries];
        const common = { cards: [card], agents: reviewScenario || acceptanceScenario === 'dispatch-not-saved' ? [agent, reviewer] : [agent], goalWorkflowCapability: true,
          pendingDeliveryAcceptances: pending, todoOverviewCapability: compact, taskDetailScopeCapability: compact,
          archiveWorkspaceCapability: fromArchive === true,
          taskWorkspaceBindingCapability: acceptanceScenario === 'unbound-file',
          completedWorkflowHandoffIds: !acceptanceScenario || acceptedNavigation ? [task.id] : [],
          ...(acceptedNavigation && { completedWorkflowDeliverySummaries: [...olderDeliveries, task].map((handoff, index) => ({
            handoffId: handoff.id, acceptedSteps: 1, totalSteps: 1, attempt: step.attempt,
            acceptedAt: handoff.id === task.id ? '2026-11-20T00:01:00.000Z' : '2026-11-19T00:0' + index + ':00.000Z',
          })) }),
          taskHistoryBodyScopeCapability: compact };
        if (acceptanceScenario === 'review-no-eligible') {
          const otherProject = { ...reviewer, id: 'other-reviewer', projectName: '另一项目' };
          common.agents = [agent, otherProject, { ...reviewer, status: 'disabled' }];
          common.activeWorkflowSteps = [{ handoffId: task.id, stepId: submitted.id, status: submitted.status,
            title: submitted.title, attempt: submitted.attempt }];
        }
        const overviewHandoffs = tasks.map(({ id, cardId, agentId, goal, execution, createdAt }) =>
          ({ id, cardId, agentId, goal, execution, createdAt,
            snapshot: { card: { title: card.title, projectName: card.projectName }, agent: { name: agent.name } } }));
        const adapter = {
          ...(acceptanceScenario === 'review-no-eligible' ? {
            createAgent: async input => {
              const saved = { ...input, id: 'new-reviewer', status: 'enabled' };
              common.agents = [...common.agents, saved];
              return saved;
            },
          } : {}),
          ...(fromArchive ? {
            getGenericArchiveState: async () => ({ status: 'ready', files: [{ path: 'README.md', title: '合成任务档案' }] }),
            previewGenericArchiveFile: async ({ path }) => ({ path, content: '# 合成任务档案', task: { id: task.id, cardId: task.cardId } }),
          } : {}),
          ...(compact ? {
            getWorkspaceOverview: async () => {
              window.workspaceReads.overview++;
              return { ...common, handoffs: [], overviewHandoffs };
            },
            getWorkspaceDetail: async () => { throw new Error('Unexpected full card history'); },
            getWorkspaceTaskHistory: async (cardId, ids) => {
              window.workspaceReads.details.push(cardId);
              if (reviewScenario || reworkScenario) window.reviewDetailReads.push(ids);
              if (window.holdNextAssignmentDetail && ids.includes(reviewTask.id)) {
                window.holdNextAssignmentDetail = false;
                await new Promise(resolve => { window.finishHeldAssignmentDetail = resolve; });
              }
              if (acceptanceScenario === 'review-detail' && ids.includes(reviewTask.id) && !window.allowReviewReadback) throw new Error('fixture review detail unavailable');
              if (acceptanceScenario === 'dispatch-detail' && ids.includes(child.id) && !window.allowDispatchReadback) throw new Error('fixture dispatch detail unavailable');
              if (acceptanceScenario === 'unbound-file' && ids.includes(child.id) && window.failWorkspaceTaskRead) throw new Error('fixture workspace task read failed');
              return { ...common, detailCardId: cardId, detailHandoffIds: ids, overviewHandoffs,
                handoffs: (reworkScenario ? [...tasks, reworkTask] : tasks).filter(task => task.cardId === cardId && ids.includes(task.id)) };
            },
          } : {}),
          ...(compact || reworkScenario ? {
            getHandoff: async (id) => {
              window.workspaceReads.handoffs.push(id);
              if (reworkScenario && id === reworkTask.id) return reworkTask;
              return tasks.find(task => task.id === id);
            },
          } : {}),
          getWorkspace: async () => {
            window.workspaceReads.full++;
            return { ...common, handoffs: tasks };
          },
          listCardLinks: async () => ({ links: [] }),
          ...(reworkScenario ? {
            async getRecoveredReviewReworkState({ handoffId, stepId }) {
              if (handoffId !== task.id || stepId !== step.id) return { receipt: null };
              return { receipt: { receiptId: 'fixture-rework-receipt', status: 'finished', expiresAt: 0, executorUsed: 1, reviewerUsed: 1,
                additionalBudgets: { executorModelRequests: 1, reviewerModelRequests: 1, maxAdditionalDispatches: 2 },
                binding: { participants: { reviewer: { agentId: reviewer.id } } },
                tasks: [{ handoffId: reworkTask.id, role: 'reviewer', status: 'completed' }] } };
            },
            ...Object.fromEntries(['previewRecoveredReviewRework', 'approveRecoveredReviewRework', 'reserveRecoveredReviewRework',
              'previewRecoveredReviewReworkActivation', 'activateRecoveredReviewRework', 'revokeRecoveredReviewRework'].map(name =>
              [name, async () => { (window.unexpectedReworkActions ??= []).push(name); throw new Error('unexpected rework mutation'); }])),
          } : {}),
          getGoalWorkflow: async (handoffId) => {
            if (reworkScenario && handoffId === reworkTask.id) return null;
            window.fixture.reads++;
            if (acceptanceScenario === 'archive-multiple-one-left') {
              return { ...workflow, steps: [alreadyAccepted, another] };
            }
            if (window.holdNextWorkflowRead) {
              window.holdNextWorkflowRead = false;
              return new Promise(resolve => { window.finishHeldWorkflow = () => resolve(null); });
            }
            if (acceptanceScenario === 'workflow-unbound' && window.fixture.reads === 1) {
              return { ...workflow, handoffId: 'other-fixture-task' };
            }
            if (reviewScenario && window.reviewWrites.length) {
              if (acceptanceScenario === 'review-unavailable' && !window.allowReviewReadback) throw new Error('fixture review readback unavailable');
              return savedWorkflow;
            }
            if (dispatchScenario && window.dispatchWrites.length) {
              if (acceptanceScenario === 'dispatch-unavailable' && !window.allowDispatchReadback) throw new Error('fixture dispatch readback unavailable');
              return savedWorkflow ?? workflow;
            }
            if (acceptanceScenario && window.fixture.accepted) {
              if (!hasDeliveryFile && acceptanceScenario !== 'different-acceptance' && window.fixture.reads === 2) {
                throw new Error('fixture workflow reread unavailable');
              }
              return savedWorkflow;
            }
            if (acceptanceScenario?.startsWith('archive-') && window.fixture.archives.length) {
              if (acceptanceScenario === 'archive-lost' && window.fixture.reads === 2) throw new Error('fixture archive reread unavailable');
              return savedWorkflow;
            }
            if (returnScenario && window.deliveryReturns.length) return savedWorkflow;
            if (window.fixture.accepted || window.fixture.archives.length) throw new Error('fixture workflow reread unavailable');
            return workflow;
          },
          ...(acceptanceScenario === 'unbound-file' ? {
            getTaskWorkspaceBinding: async (id) => { window.workspaceBindingReads.push(id); return null; },
            inspectTaskWorkspaceBinding: async () => { throw new Error('Unexpected repository inspection'); },
            previewTaskWorkspaceBinding: async () => { throw new Error('Unexpected binding preview'); },
            bindTaskWorkspace: async () => { throw new Error('Unexpected binding write'); },
          } : {}),
          inspectGoalWorkflowDeliveryFile: acceptanceScenario === 'no-file-preview' ? undefined : async (input) => {
            window.fixture.inspected.push(input);
            if (hasAcceptedOriginals && input.reportReference === acceptedReport) {
              return input.file === 'delivery.txt'
                ? { status: 'verified', version: { revision: 1 },
                    file: { status: 'verified', digest: '1'.repeat(64), preview: '终验时的合成原文件' } }
                : { status: 'unavailable', reason: 'accepted-original-file-digest-mismatch', file: null };
            }
            if (hasHistoricalFiles && input.reportReference === narrowHistoricalReport) {
              return { status: 'unavailable', reason: 'historical-required-file-unverified', file: null };
            }
            if (hasHistoricalFiles && input.reportReference === historicalReport) {
              return input.file === 'delivery.txt'
                ? { status: 'verified', version: { revision: 1 },
                    file: { status: 'verified', digest: '7'.repeat(64), preview: '原版的第二轮必交文件' } }
                : { status: 'unavailable', reason: 'historical-required-file-unverified', file: null };
            }
            if (window.holdNextDeliveryFile) {
              window.holdNextDeliveryFile = false;
              return new Promise(resolve => { window.finishHeldDeliveryFile = () => resolve({ status: 'verified',
                version: { revision: 99 }, file: { status: 'verified', digest: '9'.repeat(64), preview: '不应显示的迟到文件' } }); });
            }
            if (hasTwoFiles) {
              const fileReads = window.fixture.inspected.filter(item => item.file === input.file).length;
              const revision = input.file === 'report.txt' || fileReads > 2 ? 2 : 1;
              return { status: 'verified', version: { revision },
                file: { status: 'verified', digest: String(revision).repeat(64), preview: '合成预览 ' + input.file } };
            }
            if (input.file === 'delivery.txt') {
              if (acceptanceScenario === 'unbound-file') return { status: 'unavailable', reason: 'workspace-binding-missing', file: null };
              const revision = writeCount + 1;
              return { status: 'verified', version: { revision },
                file: { status: 'verified', digest: String(revision).repeat(64), preview: '合成交付文件 v' + revision } };
            }
            return { status: 'verified', file: { status: 'verified', digest: reportDigest, preview: '第一轮原始报告内容' } };
          },
          recordGoalWorkflowDeliveryAcceptance: async (input) => {
            writeCount++;
            window.fixture.accepted = input;
            if (['lost-before-save', 'different-result'].includes(acceptanceScenario) && writeCount === 1) {
              if (acceptanceScenario === 'different-result') {
                const newer = { ...attempt, resultDigest: 'd'.repeat(64) };
                savedWorkflow = { ...workflow, steps: [{ ...step, attempts: [first, second, newer] }] };
              }
              throw new Error('fixture request did not save');
            }
            if (acceptanceScenario === 'stale-file' && writeCount === 1) throw new Error('goal-workflow-rework-files-changed');
            const otherWindow = acceptanceScenario === 'different-acceptance';
            const deliveryAcceptance = { acceptedAt: '2026-11-20T00:01:00.000Z', resultDigest: input.resultDigest,
              note: otherWindow ? '另一个窗口已登记的小结' : input.note,
              ...(input.fileEvidence ? { fileEvidence: input.fileEvidence } : {}) };
            const base = ownerReviewScenario ? savedWorkflow : workflow;
            const currentStep = ownerReviewScenario ? base.steps[0] : step;
            savedWorkflow = { ...base, steps: [{ ...currentStep, attempts: [first, second,
              { ...currentStep.attempts.at(-1), deliveryAcceptance }] }, ...base.steps.slice(1)] };
            if (otherWindow) throw new Error('goal-workflow-delivery-acceptance-already-recorded');
            if (acceptanceScenario === 'held-save') {
              const captured = savedWorkflow;
              return new Promise(resolve => { window.finishHeldAcceptance = () => resolve(captured); });
            }
            if (acceptanceScenario === 'lost') throw new Error('fixture reply lost after saving');
            if (acceptanceScenario === 'missing') return null;
            return savedWorkflow;
          },
          updateGoalWorkflow: async (input) => {
            if (input.action === 'return-delivery' && returnScenario) {
              window.deliveryReturns.push(input);
              savedWorkflow = { ...savedWorkflow, status: 'active', steps: savedWorkflow.steps.map(item => {
                const latest = item.attempts.at(-1);
                const returned = { decision: 'rework', note: input.note,
                  ownerDeliveryReturn: true, attempt: item.attempt, resultDigest: latest.resultDigest,
                  reviewedBy: { source: 'owner' }, history: [latest.review] };
                return { ...item, status: 'rework', review: returned,
                  attempts: [...item.attempts.slice(0, -1), { ...latest, status: 'rework', review: returned }] };
              }) };
              if (acceptanceScenario === 'return-delivery-lost') throw new Error('fixture lost reply after recording return');
              return savedWorkflow;
            }
            if (input.action === 'review' && ownerReviewScenario) {
              window.reviewWrites.push(input);
              const ownerReview = { decision: input.decision, note: input.note, ownerSaveId: input.ownerSave.id,
                reviewedAt: '2026-11-20T00:00:00.000Z', reviewedBy: { source: 'owner' } };
              savedWorkflow = { ...workflow, status: followup.some(step => step.status === 'planned') ? 'active' : 'complete',
                steps: [{ ...submitted, status: 'accepted', review: ownerReview,
                  attempts: [first, second, { ...attempt, review: ownerReview }] }, ...followup] };
              if (acceptanceScenario === 'review-owner-lost') throw new Error('fixture lost reply after recording review');
              return savedWorkflow;
            }
            if (input.action === 'dispatch') {
              window.dispatchWrites.push(input);
              if (acceptanceScenario === 'dispatch-not-saved') throw new Error('fixture dispatch not saved');
              tasks.push(child);
              const dispatched = { attempt: 3, assigneeId: agent.id, childHandoffId: child.id, status: 'dispatched' };
              savedWorkflow = { ...workflow, steps: [{ ...rework, ...dispatched, attempts: [first, second, dispatched] }] };
              if (acceptanceScenario === 'dispatch-held') {
                return new Promise(resolve => { window.finishHeldAssignment = () => resolve(savedWorkflow); });
              }
              if (acceptanceScenario === 'dispatch-lost' || acceptanceScenario === 'dispatch-unavailable') throw new Error('fixture lost dispatch reply');
              return savedWorkflow;
            }
            if (input.action === 'assign-review') {
              window.reviewWrites.push(input);
              if (acceptanceScenario === 'review-stale') {
                const next = { ...attempt, attempt: 4, resultDigest: 'd'.repeat(64) };
                savedWorkflow = { ...workflow, steps: [{ ...submitted, attempt: 4, attempts: [first, second, attempt, next] }] };
                throw new Error('goal-workflow-review-binding-changed');
              }
              tasks.push(reviewTask);
              const reviewAssignment = { handoffId: reviewTask.id, reviewerAgentId: reviewer.id,
                attempt: 3, reviewRound: 1, resultDigest: attempt.resultDigest, status: 'pending' };
              savedWorkflow = { ...workflow, steps: [{ ...submitted, reviewAssignment }] };
              if (acceptanceScenario === 'review-held') {
                return new Promise(resolve => { window.finishHeldAssignment = () => resolve(savedWorkflow); });
              }
              if (acceptanceScenario === 'review-lost' || acceptanceScenario === 'review-unavailable') throw new Error('fixture lost reply after assignment');
              return { ...savedWorkflow, reviewHandoffId: reviewTask.id };
            }
            window.fixture.archives.push(input);
            const firstArchive = window.fixture.archives.length === 1;
            if (acceptanceScenario === 'archive-unsent' && firstArchive) throw new Error('fixture archive did not save');
            savedWorkflow = { ...savedWorkflow, status: 'archived', archivedAt: '2026-11-20T00:02:00.000Z' };
            if (acceptanceScenario === 'archive-held') {
              return new Promise(resolve => { window.finishHeldArchive = () => resolve(savedWorkflow); });
            }
            if (acceptanceScenario === 'archive-lost') throw new Error('fixture archive reply lost');
            if (acceptanceScenario === 'archive-wrong-workflow') return { ...savedWorkflow, handoffId: 'other-fixture-task' };
            return savedWorkflow;
          },
        };
        createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview={!compact} />);
      `,
      resolveDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client'),
      loader: 'jsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const openTodo = async (acceptanceScenario = null, width = 1200, compact = true) => {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      page.setDefaultTimeout(5000);
      await page.setContent('<!doctype html><div id="root"></div>');
      await page.evaluate(({ scenario, compact }) => {
        window.acceptanceScenario = scenario;
        window.useCompactTodo = compact;
      }, { scenario: acceptanceScenario, compact });
      await page.addScriptTag({ content: outputFiles[0].text });
      await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: /^任务/u }).click();
      if (acceptanceScenario === 'accepted-navigation' || /^(review|dispatch|archive-multiple)-/.test(acceptanceScenario ?? '')) return page;
      await page.getByLabel('其他状态').selectOption('waiting');
      await page.getByRole('region', { name: '任务筛选结果' }).getByText('待用户终验', { exact: true }).waitFor();
      expect(await page.evaluate(() => window.workspaceReads)).toEqual({ overview: compact ? 1 : 0, full: compact ? 0 : 1, details: [], handoffs: [] });
      return page;
    };
    const openTask = async (acceptanceScenario = null, compact = true) => {
      const page = await openTodo(acceptanceScenario, 1200, compact);
      await page.getByRole('region', { name: '需要你决定' }).getByRole('button', { name: /^查看待终验任务：/ }).click();
      const focus = acceptanceScenario === 'accepted-originals' ? '#workflow-delivery-acceptance-fixture-step:focus'
        : acceptanceScenario === 'no-file-preview' ? '#workflow-delivery-acceptance-fixture-step-source[open] summary:focus'
         : acceptanceScenario?.startsWith('rework-link-')
           || ['stale-file', 'unbound-file', 'two-file-acceptance', 'historical-files'].includes(acceptanceScenario)
          ? '#workflow-delivery-acceptance-fixture-step-files:focus' : '#workflow-delivery-acceptance-fixture-step > h6:focus';
      await page.locator(focus).waitFor();
      expect(await page.evaluate(() => window.workspaceReads)).toEqual({ overview: compact ? 1 : 0, full: compact ? 0 : 1,
        details: compact ? ['fixture-card'] : [], handoffs: [] });
      return page;
    };
    const applyWorkspaceStyles = async (page) => {
      for (const file of ['workbench.css', 'interface.css']) {
        await page.addStyleTag({ content: readFileSync(new URL(`../src/client/${file}`, import.meta.url), 'utf8') });
      }
      await page.addStyleTag({ content: 'html, body, #root { width: 100%; height: 100%; margin: 0; }' });
    };
    await run({ openTodo, openTask, applyWorkspaceStyles });
  } finally {
    await browser.close();
  }
}

it('can select an earlier report from the same round to verify the original required file', () =>
  withWorkflowDeliveryFixture(async ({ openTask }) => {
    const page = await openTask('historical-files');
    const panel = page.getByRole('region', { name: '交付详情', exact: true });
    await panel.getByText('对照返工前后', { exact: true }).locator('..').press('Enter');
    const historical = panel.getByRole('region', { name: '第 2 轮成果记录', exact: true });
    await historical.getByText('预览第 2 轮必交原文件', { exact: true }).press('Enter');
    const reports = historical.getByRole('combobox', { name: '用于核对原文件的报告', exact: true });
    await reports.selectOption({ label: 'run-abc123 · 指纹 ' + 'b'.repeat(12) });
    const files = historical.getByRole('region', { name: '所选报告登记的必交文件' });
    await files.getByRole('button', { name: '预览此轮原文件：delivery.txt', exact: true }).press('Enter');
    const preview = files.getByLabel('文件内容：delivery.txt');
    await preview.waitFor();
    expect(await preview.innerText()).toBe('原版的第二轮必交文件');
    await reports.selectOption({ label: 'run-narrow · 指纹 ' + 'c'.repeat(12) });
    expect(await preview.count()).toBe(0);
    await files.getByRole('button', { name: '预览此轮原文件：delivery.txt', exact: true }).press('Enter');
    await files.getByText(/无法按该轮报告和 Git 提交核验原文件/).waitFor();
    expect(await preview.count()).toBe(0);
    expect(await page.evaluate(() => window.fixture.inspected)).toEqual(['abc123', 'narrow'].map((report, index) => ({
      handoffId: 'fixture-task', stepId: 'fixture-step', attempt: 2, resultDigest: '2'.repeat(64), file: 'delivery.txt',
      reportReference: '.work/dsh-workbench-test-evidence/run-' + report + '/run.json', logDigest: (index ? 'c' : 'b').repeat(64),
    })));
    expect(await page.evaluate(() => window.deliveryWrites())).toBe(0);
  }), 12_000);

it('reads the accepted original from the receipt without submitting or exposing a mismatched file', () =>
  withWorkflowDeliveryFixture(async ({ openTask }) => {
    const page = await openTask('accepted-originals');
    const receipt = page.getByRole('region', { name: '终验回执', exact: true });
    await receipt.getByText('预览第 3 轮终验原文件', { exact: true }).press('Enter');
    await receipt.getByRole('button', { name: '预览此轮原文件：delivery.txt', exact: true }).press('Enter');
    await receipt.getByText('终验时的合成原文件', { exact: true }).waitFor();
    await receipt.getByRole('button', { name: '预览此轮原文件：report.txt', exact: true }).press('Enter');
    await receipt.getByText(/该报告对应的原文件与终验指纹不一致/).waitFor();
    expect(await receipt.getByLabel('文件内容：report.txt').count()).toBe(0);
    expect(await page.evaluate(() => window.fixture.inspected)).toEqual(['delivery.txt', 'report.txt'].map(file => ({
      handoffId: 'fixture-task', stepId: 'fixture-step', attempt: 3, resultDigest: 'a'.repeat(64), file,
      reportReference: '.work/dsh-workbench-test-evidence/run-third1/run.json', logDigest: 'b'.repeat(64),
    })));
    expect(await page.evaluate(() => window.deliveryWrites())).toBe(0);
  }), 12_000);

it('keeps executed reports reachable after later checks omit a run', () =>
  withWorkflowDeliveryFixture(async ({ openTask }) => {
    const page = await openTask('skipped-run-evidence');
    const panel = page.getByRole('region', { name: '交付详情', exact: true });
    await panel.getByText('运行记录 · 跳过 1 项', { exact: true }).waitFor();
    await panel.locator('.workflow-rework > summary').press('Enter');
    await panel.locator('.workflow-rework .workflow-review-results > li > details > summary')
      .filter({ hasText: '登记运行结果由失败转为通过' }).press('Enter', { timeout: 2_000 });
    const verify = async (area, name, status) => {
      const disclosure = area.locator(':scope > details > summary').filter({ hasText: '负责人登记的运行记录' });
      await disclosure.press('Enter');
      const report = disclosure.locator('..');
      await report.getByText('运行状态 · ' + status, { exact: true }).waitFor();
      await report.getByRole('button', { name: '在绑定工作区预览运行记录：' + name, exact: true }).press('Enter');
      await report.getByLabel('文件内容：' + name, { exact: true }).waitFor();
    };
    await verify(panel.getByRole('region', { name: '第 2 轮检查', exact: true }), 'round-two.json', '登记失败');
    await verify(panel.getByRole('region', { name: '第 3 轮检查', exact: true }), 'round-three.json', '登记通过');
    const previousSummary = panel.locator(':scope > details > summary').filter({ hasText: /^负责人登记的运行记录$/u });
    await previousSummary.press('Enter');
    const previousRuns = previousSummary.locator('..');
    await previousRuns.locator('.workflow-review-results summary').press('Enter');
    await previousRuns.getByRole('button', { name: '在绑定工作区预览运行记录：round-three.json', exact: true }).waitFor();
    expect(await page.evaluate(() => window.fixture.inspected.map(item => [item.attempt, item.resultDigest, item.file])))
      .toEqual([[2, '2'.repeat(64), 'round-two.json'], [3, 'a'.repeat(64), 'round-three.json']]);
    expect(await page.evaluate(() => window.deliveryWrites())).toBe(0);
  }), 12_000);

const expectFocusInView = target => expect.poll(() => target.evaluate(element => {
  const rect = element.getBoundingClientRect();
  return element === document.activeElement
    && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
})).toBe(true);

it('leads confirmed Owner reviews to the current delivery for final acceptance', () =>
  withWorkflowDeliveryFixture(async ({ openTodo, applyWorkspaceStyles }) => {
    for (const scenario of ['review-owner-files', 'review-owner-lost', 'review-owner-next-plan', 'review-owner-next-acceptance']) {
      const hasFile = scenario === 'review-owner-files';
      const hasNextPlan = scenario === 'review-owner-next-plan';
      const hasNextAcceptance = scenario === 'review-owner-next-acceptance';
      const page = await openTodo(scenario, hasFile || hasNextPlan ? 940 : 1200);
      await applyWorkspaceStyles(page);
      await page.getByLabel('其他状态').selectOption('recent');
      await page.getByRole('region', { name: '任务筛选结果' })
        .getByRole('button', { name: '查看任务：合成交付任务', exact: true }).press('Enter');
      await page.locator('.current-task-record > summary').press('Enter');
      const flow = page.getByRole('region', { name: '目标工作流' });
      const selfReview = flow.getByText('自行复核', { exact: true });
      if (!await selfReview.evaluate(summary => summary.parentElement.open)) await selfReview.press('Enter');
      await flow.getByRole('textbox', { name: '复核说明' }).fill('已按本轮验收标准核对。');
      await flow.getByRole('button', { name: '记录复核通过', exact: true }).press('Enter');
      const acceptance = '#workflow-delivery-acceptance-fixture-step';
      if (scenario === 'review-owner-lost') {
        expect(await flow.locator(acceptance).count()).toBe(0);
        const recheck = flow.getByRole('button', { name: '核对保存结果', exact: true });
        await expect.poll(() => recheck.isEnabled()).toBe(true);
        await recheck.press('Enter');
      }
      await flow.getByText('第 3 轮复核已通过。请核对成果并确认验收。', { exact: true }).waitFor();
      await expectFocusInView(flow.locator(hasFile ? acceptance + '-files'
        : hasNextAcceptance ? acceptance + '[open] > summary' : acceptance + ' > h6'));
      expect(await page.evaluate(() => ({ reviews: window.reviewWrites.length, accepts: window.deliveryWrites(), reads: window.fixture.inspected })))
        .toEqual({ reviews: 1, accepts: 0, reads: [] });
      if (hasFile) {
        await flow.getByRole('button', { name: '预览此文件：delivery.txt' }).press('Enter');
        await flow.getByText('合成交付文件 v1', { exact: true }).waitFor();
        await flow.getByRole('button', { name: '继续终验', exact: true }).press('Enter');
      }
      const nextPlan = flow.getByRole('button', { name: /安排下一步/ });
      const nextAcceptance = flow.getByRole('button', { name: /验收下一项/ });
      expect(await nextPlan.count() + await nextAcceptance.count()).toBe(0);
      await flow.getByRole('button', { name: '接受此版本', exact: true }).press('Enter');
      await flow.getByText('已确认第 3 轮交付', { exact: false }).waitFor();
      expect(await flow.getByText('第 3 轮复核已通过。请核对成果并确认验收。', { exact: true }).count()).toBe(0);
      expect(await page.evaluate(() => window.fixture.accepted)).toEqual({
        handoffId: 'fixture-task', stepId: 'fixture-step', attempt: 3, resultDigest: 'a'.repeat(64),
        ...(hasFile && { fileEvidence: { revision: 1, files: [{ path: 'delivery.txt', digest: '1'.repeat(64) }] } }),
      });
      if (hasNextPlan) {
        await nextPlan.press('Enter', { timeout: 2000 });
        await expectFocusInView(flow.getByRole('combobox', { name: '手动派发执行人 · 步骤 2' }));
        expect(await flow.getByText('交出核对清单', { exact: true }).isVisible()).toBe(true);
      } else if (hasNextAcceptance) {
        await nextAcceptance.press('Enter', { timeout: 2000 });
        await expectFocusInView(flow.locator('#workflow-delivery-acceptance-other-step > h6'));
      } else {
        expect(await nextPlan.count() + await nextAcceptance.count()).toBe(0);
      }
      expect(await page.evaluate(() => ({ accepts: window.deliveryWrites(), dispatches: window.dispatchWrites.length })))
        .toEqual({ accepts: 1, dispatches: 0 });
      await page.close();
    }
  }), 20_000);

async function reopenFixtureWorkflow(page, action) {
  await page.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
  await page.getByRole('button', { name: /^全部任务/ }).press('Enter');
  await page.getByRole('region', { name: '任务筛选结果' })
    .getByRole('button', { name: new RegExp(`^(?:${action}|查看任务)：合成交付任务$`, 'u') }).press('Enter');
}

it('keeps the task shell in place when opening delivery and its accepted receipt', () =>
  withWorkflowDeliveryFixture(async ({ openTodo, applyWorkspaceStyles }) => {
    const page = await openTodo('accepted-navigation');
    await applyWorkspaceStyles(page);
    await page.setViewportSize({ width: 1440, height: 720 });
    await page.addStyleTag({ content: 'body { overflow: auto; } #root { height: calc(100% + 240px); }' });
    const panel = page.locator('.todo-task-route > .detail-panel');
    const workflow = panel.getByRole('region', { name: '目标工作流', exact: true });
    const back = panel.getByRole('button', { name: '返回待办', exact: true });
    await page.getByRole('combobox', { name: '其他状态' }).selectOption('completed');
    const source = page.getByRole('region', { name: '任务筛选结果' })
      .getByRole('button', { name: '查看任务：合成交付任务', exact: true });
    await source.press('Enter');
    const quickReceipt = panel.getByRole('button', { name: '查看交付回执', exact: true });
    await quickReceipt.waitFor({ timeout: 1500 });
    await quickReceipt.press('Enter');
    await workflow.getByRole('region', { name: '终验回执', exact: true })
      .locator('[id^="workflow-delivery-acceptance-"]:focus').waitFor();
    const position = target => target.evaluate(element => {
      const panel = element.closest('.detail-panel');
      const back = Array.from(panel.querySelectorAll('.todo-sticky-detail-head button')).find(button => button.textContent === '返回待办');
      const visible = element => {
        const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      };
      return { window: window.scrollY, workbench: panel.closest('.workbench').scrollTop, back: visible(back), target: visible(element) };
    });
    for (const width of [1440, 940]) {
      await page.setViewportSize({ width, height: 720 });
      await panel.evaluate(element => {
        window.scrollTo(0, 0);
        element.closest('.workbench').scrollTop = 0;
        element.scrollTop = 0;
      });
      await panel.getByRole('button', { name: '查看任务进度与成果', exact: true }).press('Enter');
      await workflow.and(page.locator(':focus')).waitFor();
      const workflowHeading = workflow.getByRole('heading', { name: '分工与验收', exact: true });
      expect(await position(workflowHeading), `${width}px delivery jump`).toEqual({ window: 0, workbench: 0, back: true, target: true });
      await workflow.getByRole('button', { name: '查看终验回执', exact: true }).press('Enter');
      const receipt = workflow.getByRole('region', { name: '终验回执', exact: true });
      await receipt.locator('[id^="workflow-delivery-acceptance-"]:focus').waitFor();
      for (const target of [receipt.getByRole('heading', { name: '终验回执', exact: true }), receipt.locator('time')]) {
        expect(await position(target), `${width}px receipt jump`).toEqual({ window: 0, workbench: 0, back: true, target: true });
      }
    }
    await back.press('Enter');
    await expectFocusInView(source);
    await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: '验收', exact: true }).press('Enter');
    const acceptanceHistory = page.getByRole('region', { name: '交付验收记录', exact: true });
    const receiptRow = acceptanceHistory.getByRole('button', { name: /^查看验收回执：合成交付任务/u });
    const historyEntries = acceptanceHistory.locator('[data-accepted-delivery]');
    expect(await historyEntries.count()).toBe(8);
    expect(await historyEntries.first().getAttribute('aria-label')).toBe(await receiptRow.getAttribute('aria-label'));
    await receiptRow.press('Enter');
    await workflow.getByRole('region', { name: '终验回执', exact: true })
      .locator('[id^="workflow-delivery-acceptance-"]:focus').waitFor();
    await panel.getByRole('button', { name: '返回验收', exact: true }).press('Enter');
    await expectFocusInView(receiptRow);
    await acceptanceHistory.getByRole('button', { name: '显示更早的验收记录（剩余 1 项）', exact: true }).press('Enter');
    const archivedSummary = acceptanceHistory.getByRole('button', { name: /^查看验收摘要：合成历史交付 1 ·/u });
    await archivedSummary.and(page.locator(':focus')).press('Enter');
    const archivedTask = page.getByRole('region', { name: '已删除卡片的历史交办详情', exact: true });
    await archivedTask.getByText(/成果验收.*已验收 1 \/ 1 项/u).and(page.locator(':focus')).waitFor();
    await archivedTask.getByRole('button', { name: '返回验收', exact: true }).press('Enter');
    await expectFocusInView(archivedSummary);
    expect(await page.evaluate(() => window.deliveryWrites())).toBe(0);
  }), 12_000);

it('opens the targeted delivery, recovers acceptance receipts and keeps older reports', () =>
  withWorkflowDeliveryFixture(async ({ openTodo, openTask, applyWorkspaceStyles }) => {
    const compactPage = await openTask();
    await applyWorkspaceStyles(compactPage);
    await compactPage.setViewportSize({ width: 320, height: 256 });
    const narrowDetail = compactPage.locator('.todo-task-route > .detail-panel');
    const narrowDelivery = narrowDetail.getByRole('region', { name: '交付详情', exact: true });
    const otherRecords = narrowDetail.getByRole('navigation', { name: '任务详情快捷入口' });
    await otherRecords.getByRole('button', { name: '任务资料与记录', exact: true }).waitFor();
    expect(await otherRecords.getByRole('button', { name: '成果与验收', exact: true }).count()).toBe(0);
    const narrowWidths = await narrowDelivery.evaluate(delivery => {
      const evidence = delivery.querySelector('.delivery-review-evidence');
      const decision = delivery.querySelector('.delivery-review-decision');
      return { evidenceWidth: evidence.querySelector('h6').clientWidth, decisionWidth: decision.querySelector('h6').clientWidth };
    });
    expect(narrowWidths.evidenceWidth).toBeGreaterThanOrEqual(224);
    expect(narrowWidths.decisionWidth).toBeGreaterThanOrEqual(224);
    const narrowSummary = narrowDelivery.locator('.delivery-review-summary');
    expect(await narrowSummary.getByText(/本轮合成核对说明/).count()).toBe(0);
    expect(await narrowSummary.getByText(/审核结论.*验收通过/).count()).toBe(1);
    expect(await narrowSummary.getByRole('button', { name: '前往终验确认', exact: true }).count()).toBe(0);
    const decision = narrowDelivery.getByRole('region', { name: '终验决定' });
    expect(await decision.getByRole('button', { name: '接受此版本', exact: true }).isVisible()).toBe(true);
    const result = decision.locator('.delivery-result-preview');
    expect(await result.count()).toBe(1);
    expect(await result.innerText()).toContain('交付结果');
    const resultToggle = result.locator('summary');
    const resultPreview = result.locator(':scope > p');
    const fullResult = result.locator('details > p');
    expect(await fullResult.isVisible()).toBe(false);
    expect(await resultPreview.innerText()).toBe('合成交付结果。'.repeat(12) + '合成交付结果' + '…');
    expect(await resultPreview.evaluate(element =>
      element.getBoundingClientRect().height <= parseFloat(getComputedStyle(element).lineHeight) * 3 + 1)).toBe(true);
    await resultToggle.press('Enter');
    expect(await fullResult.innerText()).toBe('合成交付结果。'.repeat(24) + '\n原始结果末尾');
    expect(await resultPreview.isVisible()).toBe(false);
    await resultToggle.press('Enter');
    expect(await fullResult.isVisible()).toBe(false);
    expect(await resultToggle.evaluate(element => element === document.activeElement)).toBe(true);
    const narrowEvidence = narrowDelivery.getByRole('region', { name: '核对本轮证据' });
    expect(await narrowSummary.locator('.delivery-result-preview').count()).toBe(0);
    await narrowEvidence.getByText(/^本轮审核 ·/).press('Enter');
    const reviewExplanation = narrowEvidence.getByText(/本轮合成核对说明/);
    await reviewExplanation.waitFor();
    expect(await reviewExplanation.count()).toBe(1);
    await narrowDetail.getByRole('button', { name: '查看成果并验收', exact: true }).press('Enter');
    await expectFocusInView(narrowDetail.getByText('确认接受本轮交付', { exact: true }));
    const narrowNote = narrowDelivery.getByRole('textbox', { name: '交付小结（可选）' });
    await compactPage.keyboard.press('Tab');
    await expectFocusInView(resultToggle);
    await compactPage.keyboard.press('Tab');
    await expectFocusInView(narrowNote);
    expect(await narrowNote.evaluate(element => element.clientWidth)).toBeGreaterThanOrEqual(224);
    const paneSizes = await narrowDetail.evaluate(element => {
      const workspace = element.closest('.workbench');
      return { height: element.clientHeight, viewportHeight: workspace.clientHeight,
        horizontalOverflow: workspace.scrollWidth - workspace.clientWidth,
        nestedVerticalScroll: getComputedStyle(element).overflowY === 'auto' };
    });
    expect(paneSizes.horizontalOverflow).toBeLessThanOrEqual(1);
    expect(paneSizes.nestedVerticalScroll).toBe(false);
    expect(paneSizes.height).toBeGreaterThan(paneSizes.viewportHeight);
    await narrowDetail.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await expectFocusInView(compactPage.getByRole('region', { name: '需要你决定' }).getByRole('button', { name: /^查看待终验任务：/ }));
    await compactPage.keyboard.press('Enter');
    await compactPage.getByRole('button', { name: '查看成果并验收', exact: true }).press('Enter');
    await expectFocusInView(narrowDetail.getByText('确认接受本轮交付', { exact: true }));
    expect(await compactPage.evaluate(() => window.deliveryWrites())).toBe(0);
    await narrowDetail.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await compactPage.getByRole('button', { name: '新建交办', exact: true }).press('Enter');
    const narrowGoal = compactPage.getByRole('textbox', { name: '交办目标' });
    await expectFocusInView(narrowGoal);
    await compactPage.keyboard.type('synthetic draft');
    await compactPage.getByRole('button', { name: '取消交办草稿' }).press('Enter');
    await compactPage.getByRole('button', { name: '放弃交办草稿' }).press('Enter');
    await expectFocusInView(narrowGoal);
    expect(await narrowGoal.inputValue()).toBe('');
    await compactPage.close();

    const page = await openTask();
    const workflowPanel = page.getByRole('region', { name: '目标工作流', exact: true });
    await workflowPanel.getByText('状态：步骤复核已完成 · 1 个步骤待终验', { exact: true }).waitFor();
    const pendingStep = workflowPanel.getByRole('button', { name: '前往验收', exact: true });
    await pendingStep.press('Enter');
    await workflowPanel.locator('#workflow-delivery-acceptance-fixture-step > h6:focus').waitFor();
    expect(await page.evaluate(() => window.deliveryWrites())).toBe(0);
    const progress = page.getByRole('region', { name: '当前任务进展' });
    expect(await progress.getByRole('status').innerText()).toBe('待用户终验 · 下一步由 你 处理');
    expect(await progress.innerText()).toContain('复核已通过，可以查看成果并验收');
    expect(await page.getByRole('button', { name: '取消未启动任务', exact: true }).count()).toBe(0);
    const taskResults = page.getByRole('region', { name: '任务筛选结果' });
    await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /全部任务/ }).click();
    await taskResults.locator('.todo-awaiting-acceptance .workspace-task-row.is-awaiting_acceptance')
      .getByText('待用户终验', { exact: true }).waitFor({ timeout: 3500 });
    expect(await taskResults.locator('.todo-completed .workspace-task-row').count()).toBe(0);
    const diagnostics = page.getByLabel('任务排查');
    await diagnostics.locator('summary').first().click();
    expect(await diagnostics.getByText('待启动', { exact: true }).count()).toBe(0);
    await diagnostics.getByText('各步骤的验收与返工轮次', { exact: true }).click();
    await diagnostics.getByText('核对交付 · 已验收 · 第 3 次执行', { exact: true }).waitFor();
    expect(await page.evaluate(() => window.fixture.reads)).toBe(1);
    const comparisonDisclosure = workflowPanel.getByText('对照返工前后', { exact: true }).locator('..');
    await comparisonDisclosure.press('Enter');
    const priorResult = workflowPanel.getByRole('region', { name: '第 2 轮成果记录' }).locator('.delivery-result-preview');
    const currentResult = workflowPanel.getByRole('region', { name: '第 3 轮成果记录' }).locator('.delivery-result-preview');
    const priorFull = priorResult.locator('details > p');
    expect(await priorFull.isVisible()).toBe(false);
    await priorResult.locator('summary').press('Enter');
    expect(await priorFull.innerText()).toBe('第二轮成果。'.repeat(20) + '\n第二轮原文末尾');
    expect(await currentResult.locator('details > p').isVisible()).toBe(false);
    await priorResult.locator('summary').press('Enter');
    await comparisonDisclosure.press('Enter');
    const historyTitle = page.getByText('派发与返工历史（3 次）', { exact: true });
    await historyTitle.click();
    const history = historyTitle.locator('..');
    const selector = history.getByLabel('查看执行尝试（只读）');
    expect(await selector.inputValue()).toBe('');
    await selector.selectOption('1');
    const first = history.locator(':scope > .workflow-attempt-entry');
    const historicalResult = first.locator('.delivery-result-preview');
    const historicalToggle = historicalResult.locator('summary');
    const historicalFull = historicalResult.locator('details > p');
    expect(await historicalFull.isVisible()).toBe(false);
    await historicalToggle.press('Enter');
    expect(await historicalFull.innerText()).toBe('第一轮成果。'.repeat(20) + '\n第一轮原文末尾');
    await historicalToggle.press('Enter');
    expect(await historicalFull.isVisible()).toBe(false);
    const reviews = first.getByText(/^此前复核：/u);
    await reviews.nth(0).click();
    await reviews.nth(0).locator('..').getByText('第 1 轮真实运行记录', { exact: true }).click();
    const logPreview = first.getByRole('button', { name: '在绑定工作区预览运行记录：round-one.json', exact: true });
    await page.clock.install();
    await page.evaluate(() => { window.holdNextDeliveryFile = true; });
    await logPreview.press('Enter');
    await page.waitForFunction(() => typeof window.finishHeldDeliveryFile === 'function');
    const logState = first.getByRole('status').filter({ hasText: '正在读取工作区文件' });
    await logState.waitFor();
    await page.clock.runFor(15_000);
    await first.getByRole('status').filter({ hasText: '工作区读取超过 15 秒，请重试' }).waitFor();
    expect(await logPreview.evaluate(el => el === document.activeElement)).toBe(true);
    await logPreview.press('Enter');
    await first.getByText('第一轮原始报告内容', { exact: true }).waitFor();
    await page.evaluate(() => window.finishHeldDeliveryFile());
    await page.clock.runFor(50);
    expect(await first.getByText('不应显示的迟到文件').count()).toBe(0);
    await reviews.nth(1).click();
    await reviews.nth(1).locator('..').getByText('第 1 轮真实运行记录', { exact: true }).click();
    expect(await first.getByRole('button', { name: '在绑定工作区预览运行记录：mismatched.json', exact: true }).count()).toBe(0);
    const delivery = page.getByLabel('交付详情');
    await page.getByText('归档工作流', { exact: true }).click();
    await page.getByText('归档后，以下步骤将无法补记用户终验。', { exact: true }).waitFor({ timeout: 3500 });
    expect(await page.evaluate(() => window.fixture.archives)).toEqual([]);
    await page.getByRole('button', { name: '查看终验：核对交付', exact: true }).click();
    expect(await delivery.getByText('确认接受本轮交付', { exact: true }).evaluate(element => element === document.activeElement)).toBe(true);
    expect(await delivery.locator(':scope > :is(.delivery-review-summary,.delivery-review-evidence,.delivery-review-decision)').evaluateAll(nodes => nodes.map(node => node.className))).toEqual(['delivery-review-summary', 'delivery-review-decision', 'delivery-review-evidence']);
    const fullViewport = page.viewportSize();
    await page.setViewportSize({ width: 980, height: 530 });
    await page.getByRole('button', { name: '查看终验：核对交付', exact: true }).press('Enter');
    expect(await delivery.getByText('确认接受本轮交付', { exact: true }).evaluate(element => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return element.contains(hit);
    })).toBe(true);
    await page.setViewportSize(fullViewport);
    expect(await delivery.getByText('确认接受本轮交付', { exact: true }).evaluate(element => element === document.activeElement)).toBe(true);
    expect(await page.evaluate(() => window.fixture.accepted)).toBeNull();
    await delivery.getByLabel('交付小结（可选）').fill('保留本轮回执');
    await delivery.getByText(/终验小结未提交，仅保留在当前工作台/).waitFor();
    expect(await page.evaluate(() => window.fixture.accepted)).toBeNull();
    await delivery.getByRole('button', { name: '接受此版本' }).click();
    await delivery.getByText('交付小结 · 保留本轮回执', { exact: true }).waitFor({ timeout: 4000 });
    await delivery.getByRole('button', { name: '查看终验回执', exact: true }).press('Enter');
    await page.locator('#workflow-delivery-acceptance-fixture-step:focus').waitFor();
    await workflowPanel.getByText('状态：已全部终验', { exact: true }).waitFor();
    expect(await pendingStep.count()).toBe(0);
    const confirmation = '2026-11-20T00:01:00.000Z';
    const stamp = delivery.locator(`time[datetime="${confirmation}"]`);
    expect(await stamp.getAttribute('title')).toBe(confirmation);
    expect(await stamp.textContent()).toBe(await page.evaluate(value => new Date(value).toLocaleString(), confirmation));
    expect(await progress.getByRole('status').innerText()).toBe('工作流已完成');
    await progress.getByText('验收 · 已接受第 3 轮', { exact: true }).waitFor();
    expect(await progress.innerText()).toContain('查看交付与终验回执');
    expect(await page.locator('.current-task-record > summary').innerText()).toBe('任务记录与设置');
    const technicalHistory = page.locator('.task-technical-history');
    expect(await technicalHistory.getAttribute('open')).toBeNull();
    expect(await technicalHistory.getByText('耗时与 token', { exact: true }).isVisible()).toBe(false);
    await technicalHistory.getByText('资料与运行记录', { exact: true }).press('Enter');
    await technicalHistory.getByText('耗时与 token', { exact: true }).waitFor();
    expect(await progress.getByRole('button', { name: '查看任务进度与成果', exact: true }).isVisible()).toBe(true);
    await technicalHistory.getByText('资料与运行记录', { exact: true }).press('Enter');
    expect(await page.locator('.current-task-record .task-current-summary').count()).toBe(0);
    expect(await page.getByText('查看启动条件和授权', { exact: true }).count()).toBe(0);
    await progress.getByRole('button', { name: '查看任务进度与成果', exact: true }).click();
    await page.locator('[aria-label="目标工作流"]:focus').getByText('交付小结 · 保留本轮回执', { exact: true }).waitFor();
    await page.locator('.todo-page .daily-review-queues').waitFor({ state: 'hidden' });
    const todo = page.getByRole('region', { name: '任务筛选结果' });
    await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /全部任务/ }).click();
    await todo.locator('.todo-completed .workspace-task-row.is-completed').getByText('工作流已完成', { exact: true }).waitFor();
    await todo.locator('.todo-completed .workspace-task-row.is-completed').getByText('验收 · 已接受第 3 轮', { exact: true }).waitFor();
    await page.getByRole('navigation', { name: '常用任务筛选' }).getByRole('button', { name: /执行待跟进/ }).click();
    expect(await todo.getByText('合成交付任务', { exact: true }).count()).toBe(0);
    expect(await page.evaluate(() => window.fixture)).toEqual({ reads: 1, accepted: {
      handoffId: 'fixture-task', stepId: 'fixture-step', attempt: 3, resultDigest: 'a'.repeat(64), note: '保留本轮回执',
    }, inspected: Array(2).fill({
      handoffId: 'fixture-task', stepId: 'fixture-step', attempt: 1, resultDigest: '1'.repeat(64), file: 'round-one.json',
      logDigest: 'b'.repeat(64),
    }), archives: [] });
    expect(await page.getByRole('button', { name: '仍要归档', exact: true }).count()).toBe(0);
    await page.getByRole('button', { name: '归档工作流', exact: true }).click();
    await page.getByText(/^状态：已归档/u).waitFor({ timeout: 4000 });
    expect(await page.evaluate(() => window.fixture.archives)).toEqual([{ handoffId: 'fixture-task', action: 'archive' }]);
    expect(await page.evaluate(() => window.fixture.reads)).toBe(1);
    await delivery.getByText('交付小结 · 保留本轮回执', { exact: true }).waitFor();

    await page.close();

    const unboundWorkflow = await openTodo('workflow-unbound');
    await unboundWorkflow.getByRole('region', { name: '需要你决定' }).getByRole('button', { name: /^查看待终验任务：/ }).click();
    await unboundWorkflow.getByText(/^工作流读取失败：/).waitFor({ timeout: 3500 });
    const unboundDiagnostics = unboundWorkflow.getByLabel('任务排查');
    await unboundDiagnostics.locator('summary').first().click();
    expect(await unboundDiagnostics.getByText('各步骤的验收与返工轮次').count()).toBe(0);
    await unboundDiagnostics.getByRole('button', { name: '重读归属' }).click();
    await unboundDiagnostics.getByText('各步骤的验收与返工轮次', { exact: true }).waitFor();
    await unboundWorkflow.getByRole('region', { name: '目标工作流' }).getByText('状态：步骤复核已完成 · 1 个步骤待终验', { exact: true }).waitFor();
    expect(await unboundWorkflow.evaluate(() => window.fixture.reads)).toBe(2);
    await unboundDiagnostics.getByRole('button', { name: '重读归属' }).click();
    await unboundDiagnostics.getByText('各步骤的验收与返工轮次', { exact: true }).waitFor();
    expect(await unboundWorkflow.evaluate(() => window.fixture.reads)).toBe(3);
    await unboundWorkflow.close();

    const skip = await openTask(null, false);
    await skip.getByText('归档工作流', { exact: true }).click();
    await skip.getByRole('button', { name: '仍要归档', exact: true }).click();
    await skip.getByText(/^状态：已归档/u).waitFor({ timeout: 4000 });
    await skip.locator('.todo-page .daily-review-queues').waitFor({ state: 'hidden' });
    expect(await skip.evaluate(() => ({ accepted: window.fixture.accepted, archives: window.fixture.archives }))).toEqual({
      accepted: null,
      archives: [{ handoffId: 'fixture-task', action: 'archive' }],
    });
    await skip.close();
    for (const scenario of ['archive-lost', 'archive-unsent', 'archive-wrong-workflow']) {
      const recovery = await openTask(scenario);
      const flow = recovery.getByRole('region', { name: '目标工作流' });
      await flow.getByText('归档工作流', { exact: true }).click();
      await flow.getByRole('button', { name: '仍要归档', exact: true }).click();
      const recheck = flow.getByRole('button', { name: '核对归档状态', exact: true });
      await recheck.waitFor({ timeout: 2500 });
      expect(await flow.getByRole('button', { name: '仍要归档', exact: true }).count()).toBe(0);
      expect(await flow.getByRole('button', { name: '接受此版本', exact: true }).count()).toBe(0);
      await recheck.click();
      if (scenario === 'archive-lost') {
        await flow.getByText('当前归档状态读取失败，请重试。', { exact: true }).waitFor();
        expect(await recovery.evaluate(() => window.fixture.archives.length)).toBe(1);
        await recheck.click();
      }
      if (scenario === 'archive-unsent') {
        await flow.getByText('状态：步骤复核已完成 · 1 个步骤待终验', { exact: true }).waitFor();
        await recheck.waitFor({ state: 'hidden' });
        expect(await recovery.evaluate(() => window.fixture.archives.length)).toBe(1);
        await flow.getByText('归档工作流', { exact: true }).click();
        await flow.getByRole('button', { name: '仍要归档', exact: true }).click();
      }
      await flow.getByText(/^状态：已归档/u).waitFor();
      await recovery.locator('.todo-page .daily-review-queues').waitFor({ state: 'hidden' });
      expect(await recovery.evaluate(() => window.fixture.archives.length)).toBe(scenario === 'archive-unsent' ? 2 : 1);
      await recovery.close();
    }
    const slowArchive = await openTask('archive-held');
    const archiveFlow = slowArchive.getByRole('region', { name: '目标工作流' });
    await slowArchive.setViewportSize({ width: 720, height: 680 });
    await slowArchive.clock.install();
    await archiveFlow.getByText('归档工作流', { exact: true }).press('Enter');
    await archiveFlow.getByRole('button', { name: '仍要归档', exact: true }).press('Enter');
    await archiveFlow.getByRole('status').filter({ hasText: '正在归档工作流' }).waitFor();
    await expect.poll(() => slowArchive.evaluate(() => typeof window.finishHeldArchive)).toBe('function');
    await slowArchive.clock.fastForward(15_100);
    await archiveFlow.getByRole('alert').filter({ hasText: '归档超过 15 秒仍未确认' }).waitFor();
    const archiveCheck = archiveFlow.getByRole('button', { name: '核对归档状态', exact: true });
    await expectFocusInView(archiveCheck);
    expect(await archiveFlow.getByRole('button', { name: '接受此版本', exact: true }).count()).toBe(0);
    await slowArchive.evaluate(() => { window.holdNextWorkflowRead = true; });
    await archiveCheck.press('Enter');
    await archiveFlow.getByRole('status').filter({ hasText: '正在核对归档状态' }).waitFor();
    await expect.poll(() => slowArchive.evaluate(() => typeof window.finishHeldWorkflow)).toBe('function');
    await slowArchive.clock.fastForward(15_100);
    await archiveFlow.getByText('当前归档状态读取失败，请重试。', { exact: true }).waitFor();
    await expectFocusInView(archiveCheck);
    await archiveCheck.press('Enter');
    const archived = archiveFlow.getByText(/^状态：已归档/u);
    await expectFocusInView(archived);
    await slowArchive.evaluate(() => { window.finishHeldArchive(); window.finishHeldWorkflow(); });
    expect(await slowArchive.evaluate(() => window.fixture.archives.length)).toBe(1);
    expect(await slowArchive.evaluate(() => window.deliveryWrites())).toBe(0);
    await slowArchive.close();

    for (const scenario of ['lost', 'missing']) {
      const recovery = await openTask(scenario);
      const result = recovery.getByLabel('交付详情');
      await result.getByLabel('交付小结（可选）').fill('回查已保存的终验');
      await result.getByRole('button', { name: '接受此版本' }).click();
      await result.getByText('终验保存结果待核对，请先读取当前成果。', { exact: true }).waitFor({ timeout: 3000 });
      expect(await result.getByRole('button', { name: '接受此版本' }).isDisabled()).toBe(true);
      const recheck = result.getByRole('button', { name: '打开当前成果' });
      await recheck.click();
      await result.getByText('当前成果读取失败，请重试。', { exact: true }).waitFor();
      expect(await result.getByRole('button', { name: '接受此版本' }).isDisabled()).toBe(true);
      await recheck.click();
      await result.getByText('交付小结 · 回查已保存的终验', { exact: true }).waitFor();
      expect(await result.getByText('本窗口未登记的小结', { exact: true }).count()).toBe(0);
      await recovery.locator('.todo-page .daily-review-queues').waitFor({ state: 'hidden' });
      expect(await recovery.evaluate(() => ({ writes: window.deliveryWrites(), reads: window.fixture.reads }))).toEqual({ writes: 1, reads: 3 });
      await recovery.close();
    }
    const conflict = await openTask('different-acceptance');
    const conflictDelivery = conflict.getByLabel('交付详情');
    await conflictDelivery.getByLabel('交付小结（可选）').fill('本窗口拟提交的另一份小结');
    await conflictDelivery.getByRole('button', { name: '接受此版本' }).press('Enter');
    await conflictDelivery.getByRole('button', { name: '打开当前成果' }).press('Enter');
    const conflictReceipt = conflictDelivery.getByRole('region', { name: '终验回执', exact: true });
    await conflictReceipt.getByText('交付小结 · 另一个窗口已登记的小结', { exact: true }).waitFor();
    await conflictReceipt.getByText('本窗口未登记的小结', { exact: true }).press('Enter');
    await conflictReceipt.getByText('本窗口拟提交的另一份小结', { exact: true }).waitFor();
    expect(await conflictDelivery.getByRole('button', { name: '接受此版本' }).count()).toBe(0);
    expect(await conflict.evaluate(() => window.deliveryWrites())).toBe(1);
    await conflict.close();
    const delayed = await openTask('held-save');
    const delayedDelivery = delayed.getByLabel('交付详情');
    await delayed.setViewportSize({ width: 720, height: 680 });
    await delayed.clock.install();
    await delayedDelivery.getByLabel('交付小结（可选）').fill('宿主已保存的本轮小结');
    const delayedAccept = delayedDelivery.getByRole('button', { name: '接受此版本' });
    await delayedAccept.press('Enter');
    await delayedDelivery.getByRole('status').filter({ hasText: '正在保存终验' }).waitFor();
    await expect.poll(() => delayed.evaluate(() => typeof window.finishHeldAcceptance)).toBe('function');
    await delayed.clock.fastForward(15_100);
    await delayedDelivery.getByRole('alert').filter({ hasText: '终验保存超过 15 秒仍未确认' }).waitFor();
    const delayedCheck = delayedDelivery.getByRole('button', { name: '打开当前成果' });
    await expectFocusInView(delayedCheck);
    expect(await delayedAccept.isDisabled()).toBe(true);
    const delayedNote = delayedDelivery.getByLabel('交付小结（可选）');
    expect(await delayedNote.inputValue()).toBe('宿主已保存的本轮小结');
    expect(await delayedNote.getAttribute('readonly')).not.toBeNull();
    await delayed.evaluate(() => { window.holdNextWorkflowRead = true; });
    await delayedCheck.press('Enter');
    await delayedDelivery.getByRole('status').filter({ hasText: '正在核对终验结果' }).waitFor();
    await expect.poll(() => delayed.evaluate(() => typeof window.finishHeldWorkflow)).toBe('function');
    await delayed.clock.fastForward(15_100);
    await delayedDelivery.getByText('当前成果读取失败，请重试。', { exact: true }).waitFor();
    await expectFocusInView(delayedCheck);
    await delayedCheck.press('Enter');
    const delayedReceipt = delayed.locator('#workflow-delivery-acceptance-fixture-step');
    await delayedReceipt.getByText('交付小结 · 宿主已保存的本轮小结', { exact: true }).waitFor();
    await expectFocusInView(delayedReceipt);
    await delayed.evaluate(() => { window.finishHeldAcceptance(); window.finishHeldWorkflow(); });
    expect(await delayed.evaluate(() => ({ writes: window.deliveryWrites(), reads: window.fixture.reads }))).toEqual({ writes: 1, reads: 3 });
    expect(await delayedReceipt.isVisible()).toBe(true);
    await delayed.close();

    const unsaved = await openTask('lost-before-save');
    const unsavedDelivery = unsaved.getByLabel('交付详情');
    const draftNote = unsavedDelivery.getByLabel('交付小结（可选）');
    const acceptUnsaved = unsavedDelivery.getByRole('button', { name: '接受此版本' });
    const readUnsaved = unsavedDelivery.getByRole('button', { name: '打开当前成果' });
    await draftNote.fill('人工核对后保留的终验小结');
    await acceptUnsaved.click();
    await readUnsaved.click();
    await unsavedDelivery.getByText('当前成果读取失败，请重试。', { exact: true }).waitFor();
    expect(await acceptUnsaved.isDisabled()).toBe(true);
    await readUnsaved.click();
    await expectFocusInView(unsavedDelivery.getByText('确认接受本轮交付', { exact: true }));
    expect(await draftNote.inputValue()).toBe('人工核对后保留的终验小结');
    expect(await unsaved.evaluate(() => window.deliveryWrites())).toBe(1);
    await acceptUnsaved.click();
    await unsavedDelivery.getByText('交付小结 · 人工核对后保留的终验小结', { exact: true }).waitFor();
    expect(await unsaved.evaluate(() => window.deliveryWrites())).toBe(2);
    await unsaved.close();

    const different = await openTask('different-result');
    const differentDelivery = different.getByLabel('交付详情');
    const differentNote = differentDelivery.getByLabel('交付小结（可选）');
    const readDifferent = differentDelivery.getByRole('button', { name: '打开当前成果' });
    await differentNote.fill('只属于旧成果的小结');
    await differentDelivery.getByRole('button', { name: '接受此版本' }).click();
    await readDifferent.click();
    await differentDelivery.getByText('当前成果读取失败，请重试。', { exact: true }).waitFor();
    await readDifferent.click();
    await expectFocusInView(differentDelivery.getByText('确认接受本轮交付', { exact: true }));
    expect(await differentNote.inputValue()).toBe('');
    expect(await different.evaluate(() => window.deliveryWrites())).toBe(1);
    await different.close();

    const unbound = await openTask('unbound-file');
    await applyWorkspaceStyles(unbound);
    await unbound.setViewportSize({ width: 720, height: 520 });
    const unboundDelivery = unbound.getByLabel('交付详情');
    await unboundDelivery.getByRole('button', { name: '预览此文件：delivery.txt' }).press('Enter');
    await unboundDelivery.getByRole('status').filter({ hasText: '执行任务未登记独立 Git 工作区' }).waitFor({ timeout: 3000 });
    const workspaceLink = unboundDelivery.getByRole('button', { name: '查看执行任务的工作区：delivery.txt' });
    await unbound.keyboard.press('Tab');
    await expectFocusInView(workspaceLink);
    await unbound.evaluate(() => { window.failWorkspaceTaskRead = true; });
    await unbound.keyboard.press('Enter');
    const readback = unbound.locator('.detail-panel').getByRole('region', { name: '任务详情读取', exact: true });
    await readback.getByText('暂时无法读取关联任务。可以重试，当前详情会保留。', { exact: true }).waitFor();
    expect(await unbound.getByRole('region', { name: '任务详情读取', exact: true }).count()).toBe(1);
    await expectFocusInView(readback.getByRole('button', { name: '重试读取任务', exact: true }));
    await readback.getByRole('button', { name: '关闭读取提示', exact: true }).press('Enter');
    await expectFocusInView(workspaceLink);
    await unbound.evaluate(() => { window.failWorkspaceTaskRead = false; });
    await unbound.keyboard.press('Enter');
    await unbound.getByRole('heading', { name: '合成交付文件', exact: true }).waitFor();
    const binding = unbound.locator('details.task-workspace-binding[open]');
    await expectFocusInView(binding.getByText('代码工作区与修改范围', { exact: true }));
    await binding.getByText('此任务尚未关联代码工作区。', { exact: true }).waitFor();
    await unbound.getByRole('button', { name: '返回上一个任务：合成交付任务' }).press('Enter');
    await expectFocusInView(workspaceLink);
    expect(await unbound.evaluate(() => window.workspaceBindingReads)).toEqual(['fixture-child']);
    await unboundDelivery.getByText('确认接受本轮交付', { exact: true }).press('Enter');
    expect(await unboundDelivery.getByRole('button', { name: '接受此版本' }).isDisabled()).toBe(true);
    expect(await unbound.evaluate(() => window.deliveryWrites())).toBe(0);
    await unbound.close();

    const unavailable = await openTask('no-file-preview');
    const unavailableDelivery = unavailable.getByRole('region', { name: '交付详情', exact: true });
    const fileSource = unavailableDelivery.getByText('文件登记与执行任务', { exact: true });
    await expectFocusInView(fileSource);
    await fileSource.press('Enter');
    await unavailableDelivery.getByRole('button', { name: '核对文件来源', exact: true }).press('Enter');
    await expectFocusInView(fileSource);
    await unavailableDelivery.getByText('当前没有已绑定的只读预览入口。可在「文件登记与执行任务」核对交付来源。', { exact: true }).waitFor();
    expect(await unavailableDelivery.getByText('请预览全部必交文件。', { exact: false }).count()).toBe(0);
    expect(await unavailableDelivery.getByRole('button', { name: '继续终验', exact: true }).count()).toBe(0);
    await unavailableDelivery.getByText('确认接受本轮交付', { exact: true }).press('Enter');
    await unavailableDelivery.getByText('当前无法预览必交文件，暂不能终验。', { exact: false }).waitFor();
    expect(await unavailableDelivery.getByRole('button', { name: '接受此版本' }).isDisabled()).toBe(true);
    expect(await unavailable.evaluate(() => window.deliveryWrites())).toBe(0);
    await unavailable.close();

    const stale = await openTask('stale-file');
    const deliveryFile = stale.getByLabel('交付详情');
    const previewFile = deliveryFile.getByRole('button', { name: '预览此文件：delivery.txt' });
    const acceptFile = deliveryFile.getByRole('button', { name: '接受此版本' });
    await previewFile.click();
    await deliveryFile.getByRole('button', { name: '继续终验', exact: true }).click();
    await acceptFile.click();
    await deliveryFile.getByRole('alert').getByText('成果或验收记录已更新，请打开当前成果重新核对。', { exact: true }).waitFor();
    await deliveryFile.getByRole('button', { name: '打开当前成果' }).click();
    await deliveryFile.getByText('确认接受本轮交付', { exact: true }).click();
    expect(await acceptFile.isDisabled()).toBe(true);
    expect(await deliveryFile.getByText('合成交付文件 v1', { exact: true }).count()).toBe(0);
    await previewFile.click();
    await deliveryFile.getByText('合成交付文件 v2', { exact: true }).waitFor();
    await acceptFile.click();
    await deliveryFile.getByText('已确认第 3 轮交付', { exact: false }).waitFor();
    await deliveryFile.getByText('本次预览与终验时的文件指纹一致。', { exact: true }).waitFor();
    await previewFile.click();
    await deliveryFile.getByText('合成交付文件 v3', { exact: true }).waitFor();
    const mismatch = deliveryFile.getByRole('status').filter({ hasText: '本次预览与终验时的文件指纹不同。' });
    await mismatch.waitFor();
    const comparison = deliveryFile.getByText('文件版本与校验信息', { exact: true });
    const acceptedDigest = comparison.locator('..').getByText('2'.repeat(64), { exact: true });
    expect(await acceptedDigest.isVisible()).toBe(false);
    await comparison.press('Enter');
    await acceptedDigest.waitFor();
    await comparison.locator('..').getByText('3'.repeat(64), { exact: true }).waitFor();
    await deliveryFile.getByText('已确认第 3 轮交付', { exact: false }).waitFor();
    expect(await stale.evaluate(() => ({ writes: window.deliveryWrites(), reads: window.fixture.reads,
      acceptedFiles: window.fixture.accepted.fileEvidence }))).toEqual({
      writes: 2, reads: 2, acceptedFiles: { revision: 2, files: [{ path: 'delivery.txt', digest: '2'.repeat(64) }] },
    });
    await stale.close();

    const twoFiles = await openTask('two-file-acceptance');
    await applyWorkspaceStyles(twoFiles);
    await twoFiles.setViewportSize({ width: 720, height: 520 });
    const twoFileDelivery = twoFiles.getByRole('region', { name: '交付详情', exact: true });
    const requiredFiles = twoFileDelivery.getByRole('region', { name: '必交文件', exact: true });
    const filesHeading = requiredFiles.getByRole('heading', { name: '必交文件（2）', exact: true });
    await twoFileDelivery.getByRole('button', { name: '先核对必交文件', exact: true }).press('Enter');
    await expectFocusInView(filesHeading);
    expect(await requiredFiles.getByRole('status').filter({ hasText: /已预览/ }).innerText()).toMatch(/已预览 0 \/ 2/);
    expect(await twoFiles.locator('#workflow-delivery-acceptance-fixture-step[open]').count()).toBe(0);
    const firstFile = requiredFiles.getByRole('button', { name: '预览此文件：delivery.txt', exact: true });
    await twoFiles.keyboard.press('Tab');
    await expectFocusInView(firstFile);
    await twoFiles.clock.install();
    await twoFiles.evaluate(() => { window.holdNextDeliveryFile = true; });
    await twoFiles.keyboard.press('Enter');
    await twoFiles.waitForFunction(() => typeof window.finishHeldDeliveryFile === 'function');
    await twoFiles.keyboard.press('Space');
    expect(await twoFiles.evaluate(() => window.fixture.inspected.length)).toBe(1);
    expect(await firstFile.isDisabled()).toBe(true);
    await twoFiles.clock.runFor(15_000);
    expect(await firstFile.isEnabled()).toBe(true);
    const firstFilePanel = requiredFiles.locator('.workflow-file-preview').filter({
      has: twoFiles.getByRole('button', { name: '预览此文件：delivery.txt', exact: true }),
    });
    const fileState = firstFilePanel.getByRole('status');
    await fileState.filter({ hasText: '工作区读取超过 15 秒，请重试' }).waitFor({ timeout: 3500 });
    await expectFocusInView(firstFile);
    expect(await twoFileDelivery.getByRole('button', { name: '继续终验', exact: true }).count()).toBe(0);
    await firstFile.press('Enter');
    await requiredFiles.getByText(/已预览 1 \/ 2/).waitFor();
    await twoFiles.evaluate(() => window.finishHeldDeliveryFile());
    await twoFiles.clock.runFor(50);
    expect(await requiredFiles.getByText('不应显示的迟到文件').count()).toBe(0);
    await requiredFiles.getByRole('button', { name: '预览此文件：report.txt', exact: true }).press('Enter');
    await requiredFiles.getByText(/文件来自不同工作区版本/).waitFor();
    expect(await requiredFiles.getByRole('button', { name: '继续终验', exact: true }).count()).toBe(0);
    expect(await twoFiles.evaluate(() => window.deliveryWrites())).toBe(0);
    await firstFile.press('Enter');
    await requiredFiles.getByText(/文件来自同一工作区版本/).waitFor();
    const textToggle = firstFilePanel.getByText('只读文本预览', { exact: true });
    const textPreview = firstFilePanel.getByLabel('文件内容：delivery.txt', { exact: true });
    const readsBeforeCollapse = await twoFiles.evaluate(() => window.fixture.inspected.length);
    expect(await textPreview.isVisible()).toBe(true);
    await textToggle.press('Enter');
    expect(await textPreview.isVisible()).toBe(false);
    await requiredFiles.getByText(/文件来自同一工作区版本/).waitFor();
    expect(await twoFiles.evaluate(() => window.fixture.inspected.length)).toBe(readsBeforeCollapse);
    const sourceEvidence = twoFileDelivery.getByRole('button', { name: '打开执行任务的成果与差异', exact: true });
    await twoFiles.getByRole('button', { name: '复制任务编号', exact: true }).focus();
    await sourceEvidence.dispatchEvent('click');
    await twoFiles.getByRole('heading', { name: '合成交付文件', exact: true }).waitFor();
    await twoFiles.getByRole('button', { name: '返回上一个任务：合成交付任务' }).press('Enter');
    await expectFocusInView(sourceEvidence);
    await requiredFiles.getByText(/文件来自同一工作区版本/).waitFor();
    await requiredFiles.getByRole('button', { name: '继续终验', exact: true }).press('Enter');
    await expectFocusInView(twoFileDelivery.getByText('确认接受本轮交付', { exact: true }));
    const notes = Array.from({ length: 18 }, (_, index) => `第 ${index + 1} 条交付核对记录。`).join('\n');
    await twoFileDelivery.getByLabel('交付小结（可选）').fill(notes);
    await twoFileDelivery.getByRole('button', { name: '接受此版本', exact: true }).press('Enter');
    await twoFileDelivery.getByText('已确认第 3 轮交付', { exact: false }).waitFor();
    expect(await twoFiles.evaluate(() => window.fixture.accepted.fileEvidence)).toEqual({
      revision: 2, files: [{ path: 'delivery.txt', digest: '2'.repeat(64) }, { path: 'report.txt', digest: '2'.repeat(64) }],
    });
    const receipt = twoFileDelivery.getByRole('region', { name: '终验回执', exact: true });
    const receiptBody = twoFiles.locator('#workflow-delivery-acceptance-fixture-step');
    const expectReceiptStartInView = () => expect.poll(() => receipt.evaluate(section => {
      const heading = section.querySelector('h6');
      const confirmation = section.querySelector('time');
      const visibility = element => {
        const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.left + 3, rect.top + rect.height / 2));
      };
      return { focus: section.contains(document.activeElement), heading: visibility(heading), time: visibility(confirmation) };
    })).toEqual({ focus: true, heading: true, time: true });
    await expectReceiptStartInView();
    const acceptedNote = receipt.getByText('交付小结 · 第 1 条', { exact: false });
    expect(await acceptedNote.evaluate(element => getComputedStyle(element).whiteSpace)).toBe('pre-wrap');
    expect(await acceptedNote.textContent()).toBe('交付小结 · ' + notes);
    const order = await twoFileDelivery.getByRole('region').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
    expect(order.indexOf('终验回执')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('终验回执')).toBeLessThan(order.indexOf('核对本轮证据'));
    expect(await twoFileDelivery.locator('.delivery-review-summary').getByText('交付结果', { exact: true }).count()).toBe(0);
    expect(await receipt.getByText('确认时间', { exact: false }).count()).toBe(1);
    await twoFileDelivery.getByRole('button', { name: '查看终验回执', exact: true }).press('Enter');
    await receiptBody.and(twoFiles.locator(':focus')).waitFor();
    await expectReceiptStartInView();
    await receipt.getByText('终验时核对的文件指纹', { exact: true }).press('Enter');
    const files = receipt.getByRole('listitem');
    expect(await files.count()).toBe(2);
    for (const [index, name] of ['delivery.txt', 'report.txt'].entries()) {
      const file = files.nth(index);
      expect(await file.locator('code').allTextContents()).toEqual([name, '2'.repeat(64)]);
      expect(await file.locator('code').evaluateAll(([path, digest]) =>
        digest.getBoundingClientRect().top >= path.getBoundingClientRect().bottom)).toBe(true);
      expect(await file.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    }
    await twoFiles.close();

    const multiple = await openTodo('multiple', 760);
    await applyWorkspaceStyles(multiple);
    await multiple.clock.install({ time: new Date('2026-11-24T02:15:00Z') });
    const waiting = multiple.getByRole('region', { name: '任务筛选结果' });
    await waiting.getByText('2 个步骤待终验', { exact: true }).waitFor();
    await multiple.evaluate(() => { window.holdNextWorkflowRead = true; });
    await waiting.getByRole('button', { name: '查看终验：核对另一份成果：合成交付任务', exact: true }).click();
    await multiple.waitForFunction(() => typeof window.finishHeldWorkflow === 'function');
    await multiple.clock.runFor(15_000);
    await multiple.getByRole('alert').filter({ hasText: '读取工作流超时。可重试当前任务。' }).waitFor();
    await multiple.getByRole('button', { name: '重新读取工作流' }).and(multiple.locator(':focus')).press('Enter');
    await multiple.locator('#workflow-delivery-acceptance-other-step[open] summary:focus').waitFor();
    await multiple.evaluate(() => window.finishHeldWorkflow());
    await multiple.clock.runFor(100);
    expect(await multiple.locator('#workflow-delivery-acceptance-fixture-step[open]').count()).toBe(0);
    const otherAcceptance = multiple.locator('#workflow-delivery-acceptance-other-step');
    await otherAcceptance.getByLabel('交付小结（可选）').fill('仅另一份成果的本页草稿');
    await otherAcceptance.getByText(/终验小结未提交/).waitFor();
    // A narrow desktop pane keeps only the selected detail visible. Use the
    // real return path before selecting a different task from the queue.
    expect(await waiting.isVisible()).toBe(false);
    await multiple.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await waiting.getByRole('button', { name: '查看终验：核对另一份成果：合成交付任务', exact: true }).waitFor();
    const firstDecision = multiple.getByRole('region', { name: '需要你决定' }).locator('article').filter({ hasText: '核对交付' });
    await firstDecision.getByRole('button', { name: /^查看待终验任务：/ }).click();
    await multiple.locator('#workflow-delivery-acceptance-fixture-step[open] summary:focus').waitFor();
    expect(await multiple.locator('#workflow-delivery-acceptance-other-step[open]').count()).toBe(0);
    const multipleFlow = multiple.getByRole('region', { name: '目标工作流', exact: true });
    await multipleFlow.getByText('状态：步骤复核已完成 · 2 个步骤待终验', { exact: true }).waitFor();
    const pendingSteps = multipleFlow.getByText('选择要验收的步骤', { exact: true });
    expect(await pendingSteps.evaluate(node => node.parentElement.open)).toBe(false);
    await multiple.getByRole('button', { name: '查看成果并验收', exact: true }).press('Enter');
    await pendingSteps.and(multiple.locator(':focus')).waitFor();
    expect(await pendingSteps.evaluate(node => node.parentElement.open)).toBe(true);
    await pendingSteps.locator('..').getByRole('button', { name: '核对另一份成果', exact: true }).press('Enter');
    await otherAcceptance.locator('summary:focus').waitFor();
    expect(await multiple.locator('#workflow-delivery-acceptance-fixture-step').getByLabel('交付小结（可选）').inputValue()).toBe('');
    expect(await multiple.evaluate(() => ({ reads: window.fixture.reads, writes: window.deliveryWrites() }))).toEqual({ reads: 4, writes: 0 });
    await multiple.getByRole('button', { name: '返回待办', exact: true }).press('Enter');
    await waiting.getByRole('button', { name: '查看终验：核对另一份成果：合成交付任务', exact: true }).click();
    await otherAcceptance.locator('summary:focus').waitFor();
    expect(await otherAcceptance.getByLabel('交付小结（可选）').inputValue()).toBe('仅另一份成果的本页草稿');
    expect(await multiple.evaluate(() => window.deliveryWrites())).toBe(0);
    await multiple.close();

    for (const scenario of ['changed', 'already-accepted']) {
      const current = await openTodo(scenario);
      await current.getByRole('region', { name: '需要你决定' }).getByRole('button', { name: /^查看待终验任务：/ }).click();
      if (scenario === 'changed') {
        await current.getByRole('region', { name: '目标工作流' }).getByText('该待终验步骤或轮次已变化，请核对当前工作流。', { exact: true }).waitFor();
        expect(await current.locator('#workflow-delivery-acceptance-fixture-step[open]').count()).toBe(0);
      } else {
        await current.locator('#workflow-delivery-acceptance-fixture-step:focus').getByText('交付小结 · 其他窗口已接受', { exact: true }).waitFor();
        await current.locator('.todo-page .daily-review-queues').waitFor({ state: 'hidden' });
      }
      expect(await current.evaluate(() => ({ reads: window.fixture.reads, writes: window.deliveryWrites() }))).toEqual({ reads: 1, writes: 0 });
      await current.close();
    }
  }), 60_000);

it.each(['return-delivery', 'return-delivery-lost'])('binds a final return to the current result and preserves the saved note (%s)', (scenario) =>
  withWorkflowDeliveryFixture(async ({ openTodo }) => {
    const page = await openTodo(scenario, 820);
    const queue = page.getByRole('region', { name: '需要你决定' });
    await queue.getByRole('button', { name: /^查看待终验任务：.*核对交付 · 第 3 轮$/u }).click();
    const source = page.locator('[data-workflow-step="fixture-step"]');
    const decision = source.getByRole('region', { name: '终验决定', exact: true });
    await decision.getByText('退回返工', { exact: true }).press('Enter');
    await decision.getByText('还会把 核对另一份成果 标为待返工。', { exact: true }).waitFor();
    const submit = decision.getByRole('button', { name: '记录退回', exact: true });
    expect(await submit.isDisabled()).toBe(true);
    const note = '先按原编号找回任务并核对状态。';
    await decision.getByLabel('退回意见', { exact: true }).fill(note);
    await submit.press('Enter');
    await source.getByText('终验退回意见 · ' + note, { exact: true }).waitFor();
    await page.locator('[data-workflow-step="other-step"]').getByText('终验退回意见 · ' + note, { exact: true }).waitFor();
    expect(await source.getByRole('button', { name: '接受此版本', exact: true }).count()).toBe(0);
    expect(await page.evaluate(() => window.deliveryReturns)).toEqual([{ handoffId: 'fixture-task', action: 'return-delivery',
      stepId: 'fixture-step', attempt: 3, resultDigest: 'a'.repeat(64), note }]);
    expect(await page.evaluate(() => window.deliveryWrites())).toBe(0);
  }), 15_000);

it('hides a final return where a dependent delivery has already been signed', () =>
  withWorkflowDeliveryFixture(async ({ openTodo }) => {
    const page = await openTodo('return-delivery-signed', 820);
    const queue = page.getByRole('region', { name: '需要你决定' });
    await queue.getByRole('button', { name: /^查看待终验任务：.*核对交付 · 第 3 轮$/u }).click();
    const decision = page.locator('[data-workflow-step="fixture-step"]').getByRole('region', { name: '终验决定', exact: true });
    await decision.getByRole('button', { name: '接受此版本', exact: true }).waitFor();
    expect(await decision.getByText('退回返工', { exact: true }).count()).toBe(0);
  }), 15_000);

it('opens current acceptance choices from a generic archive task', () =>
  withWorkflowDeliveryFixture(async ({ openTodo, applyWorkspaceStyles }) => {
    for (const scenario of ['archive-multiple-choose', 'archive-multiple-one-left']) {
      const page = await openTodo(scenario, 760);
      await applyWorkspaceStyles(page);
      await page.getByRole('navigation', { name: '工作台主导航' }).getByRole('button', { name: '交办', exact: true }).press('Enter');
      await page.getByText('更多操作', { exact: true }).press('Enter');
      await page.getByRole('group', { name: '交办台快捷入口', exact: true })
        .getByRole('button', { name: '打开通用档案', exact: true }).press('Enter');
      await page.getByRole('button', { name: '打开原任务', exact: true }).click();
      const otherAcceptance = page.locator(scenario === 'archive-multiple-choose' ? '#workflow-delivery-acceptance-other-step[open] > summary'
        : '#workflow-delivery-acceptance-other-step > h6');
      if (scenario === 'archive-multiple-choose') {
        const choice = page.locator('.workflow-status-summary details[open] > summary').filter({ hasText: '选择要验收的步骤' });
        await expectFocusInView(choice);
        expect(await page.locator('details[id^="workflow-delivery-acceptance-"][open]').count()).toBe(0);
        await choice.locator('..').getByRole('button', { name: '核对另一份成果', exact: true }).press('Enter');
      }
      await expectFocusInView(otherAcceptance);
      expect(await page.evaluate(() => window.deliveryWrites())).toBe(0);
      await page.getByRole('button', { name: '返回任务档案', exact: true }).press('Enter');
      await page.getByRole('button', { name: '打开原任务', exact: true }).waitFor();
      expect(await page.getByRole('combobox', { name: /^档案文件/ }).inputValue()).toBe('README.md');
      await page.close();
    }
  }), 30_000);

it('returns to the same submitted step after configuring a reviewer', () =>
  withWorkflowDeliveryFixture(async ({ openTodo, applyWorkspaceStyles }) => {
    const page = await openTodo('review-no-eligible', 900);
    await applyWorkspaceStyles(page);
    await page.getByRole('button', { name: /^全部任务/ }).press('Enter');
    await page.getByRole('button', { name: '查看待复核步骤：合成交付任务', exact: true }).press('Enter');
    const step = page.locator('[data-workflow-step="fixture-step"]');
    const selfReview = step.getByText('自行复核', { exact: true });
    const independentReview = step.getByText('安排独立复核', { exact: true });
    const configure = independentReview.locator('..').getByRole('button', { name: '前往 Agent 设置', exact: true });
    await selfReview.and(page.locator(':focus')).waitFor();
    expect(await step.getByLabel('独立复核人').count()).toBe(0);
    await independentReview.press('Enter');
    await configure.press('Enter');
    const back = page.getByRole('button', { name: '返回原步骤', exact: true });
    await back.press('Enter');
    await selfReview.and(page.locator(':focus')).waitFor();
    await independentReview.press('Enter');
    await configure.press('Enter');
    await page.getByRole('button', { name: '新增 Agent', exact: true }).press('Enter');
    const editor = page.getByRole('region', { name: '新增 Agent', exact: true });
    await editor.getByRole('textbox', { name: '名称', exact: true }).fill('新建合成复核人');
    await back.press('Enter');
    await page.getByText('请先保存或放弃 Agent 草稿，再返回步骤。', { exact: true }).waitFor();
    await editor.getByRole('button', { name: '保存', exact: true }).press('Enter');
    await page.getByText('成员已保存。', { exact: true }).waitFor();
    await back.press('Enter');
    const reviewer = step.getByLabel('独立复核人');
    await reviewer.and(page.locator(':focus')).waitFor();
    expect(await reviewer.locator('option').evaluateAll(options => options.map(option => option.value)))
      .toEqual(['', 'new-reviewer']);
    expect(await reviewer.inputValue()).toBe('');
    expect(await step.getByRole('button', { name: '创建独立复核任务' }).isDisabled()).toBe(true);
    expect(await page.evaluate(() => window.reviewWrites)).toEqual([]);
  }), 15_000);

it('recovers review and dispatch requests and reopens the rework linked to its receipt', () =>
  withWorkflowDeliveryFixture(async ({ openTodo, openTask, applyWorkspaceStyles }) => {
    for (const [scenario, message] of [
      ['review-direct', '已创建独立复核任务'], ['review-lost', '已核对本轮独立复核任务'],
      ['review-stale', '交付轮次或成果已变化。请核对当前轮次再创建独立复核。'],
      ['review-unavailable', '独立复核任务创建结果暂未确认。请使用「核对复核分配」。'],
      ['review-detail', '复核分配已确认，任务详情暂不可用。请使用「读取复核任务详情」。'],
    ]) {
      const current = await openTodo(scenario);
      await current.getByLabel('其他状态').selectOption('recent');
      const row = current.getByRole('region', { name: '任务筛选结果' }).locator('article').filter({ hasText: '合成交付任务' })
        .getByRole('button', { name: /^查看任务：/ });
      await row.click();
      await current.locator('.current-task-record > summary').press('Enter');
      const panel = current.getByRole('region', { name: '目标工作流' });
      const reviewer = panel.getByLabel('独立复核人');
      await reviewer.selectOption('fixture-reviewer');
      if (scenario === 'review-direct') {
        await applyWorkspaceStyles(current);
        await current.setViewportSize({ width: 2100, height: 960 });
        const geometry = await reviewer.evaluate(select => {
          const action = select.closest('.button-row').querySelector('button');
          const field = select.getBoundingClientRect();
          const button = action.getBoundingClientRect();
          return { gap: button.left - field.right, bottomDifference: Math.abs(button.bottom - field.bottom) };
        });
        expect(geometry.gap).toBeGreaterThanOrEqual(0);
        expect(geometry.gap).toBeLessThanOrEqual(12);
        expect(geometry.bottomDifference).toBeLessThanOrEqual(10);
        await reopenFixtureWorkflow(current, '查看待复核步骤');
        await reviewer.waitFor();
        expect(await reviewer.inputValue()).toBe('fixture-reviewer');
      }
      await panel.getByRole('button', { name: '创建独立复核任务' }).click();
      await current.getByText(message, { exact: true }).waitFor({ timeout: 3500 });
      expect(await current.evaluate(() => window.reviewWrites)).toEqual([{
        handoffId: 'fixture-task', action: 'assign-review', stepId: 'fixture-step', reviewerAgentId: 'fixture-reviewer',
        attempt: 3, resultDigest: 'a'.repeat(64),
      }]);
      const confirmed = scenario === 'review-direct' || scenario === 'review-lost';
      const detailOnly = scenario === 'review-detail';
      expect(await current.evaluate(() => window.fixture.reads)).toBe(detailOnly ? 1 : 2);
      const detailReads = [['fixture-task']];
      if (scenario === 'review-direct') detailReads.push(['fixture-task', 'fixture-task']);
      if (confirmed || detailOnly) detailReads.push(['fixture-task', 'fixture-review-task']);
      expect(await current.evaluate(() => window.reviewDetailReads)).toEqual(detailReads);
      const reviewDetails = panel.getByRole('button', { name: '查看复核任务' });
      expect(await reviewDetails.count()).toBe(confirmed ? 1 : 0);
      if (confirmed) {
        expect(await panel.getByRole('button', { name: '创建独立复核任务' }).count()).toBe(0);
        await reviewDetails.click();
        await current.getByRole('heading', { name: '本轮合成复核任务', exact: true }).waitFor({ timeout: 3500 });
      }
      if (scenario === 'review-unavailable' || detailOnly) {
        const createReview = panel.getByRole('button', { name: '创建独立复核任务' });
        if (detailOnly) expect(await createReview.count()).toBe(0);
        else expect(await createReview.isDisabled()).toBe(true);
        await current.evaluate(() => { window.allowReviewReadback = true; });
        await panel.getByRole('button', { name: detailOnly ? '读取复核任务详情' : '核对复核分配' }).click();
        await current.getByText('已核对本轮独立复核任务', { exact: true }).waitFor();
        await reviewDetails.waitFor();
        expect(await current.evaluate(() => ({ writes: window.reviewWrites.length, reads: window.fixture.reads }))).toEqual({ writes: 1, reads: detailOnly ? 2 : 3 });
      }
      await current.close();
    }
    for (const scenario of ['dispatch-lost', 'dispatch-unavailable', 'dispatch-not-saved', 'dispatch-detail']) {
      const current = await openTodo(scenario);
      await current.getByLabel('其他状态').selectOption('recent');
      const row = current.getByRole('region', { name: '任务筛选结果' }).locator('article').filter({ hasText: '合成交付任务' })
        .getByRole('button', { name: /^查看任务：/ });
      await row.click();
      await current.locator('.current-task-record > summary').press('Enter');
      const panel = current.getByRole('region', { name: '目标工作流' });
      const dispatch = panel.getByRole('button', { name: '派发子任务' });
      if (scenario === 'dispatch-not-saved') {
        const executor = panel.getByLabel('手动派发执行人 · 步骤 1', { exact: true });
        await executor.selectOption('fixture-reviewer', { timeout: 3500 });
        await reopenFixtureWorkflow(current, '查看待返工步骤');
        await executor.waitFor();
        expect(await executor.inputValue()).toBe('fixture-reviewer');
        await executor.selectOption('fixture-agent');
      }
      await dispatch.click();
      const reconcile = panel.getByRole('button', { name: '核对派发状态' });
      if (scenario === 'dispatch-unavailable' || scenario === 'dispatch-not-saved') {
        await reconcile.waitFor({ timeout: 3500 });
        expect(await dispatch.isDisabled()).toBe(true);
        if (scenario === 'dispatch-not-saved') {
          await reopenFixtureWorkflow(current, '查看待返工步骤');
          await panel.getByText('上次派发结果尚未核对。请先核对当前步骤。', { exact: true }).waitFor();
          expect(await dispatch.isDisabled()).toBe(true);
        }
        await current.evaluate(() => { window.allowDispatchReadback = true; });
        await reconcile.click();
      }
      if (scenario === 'dispatch-not-saved') {
        await current.getByText('已读取当前步骤，请核对轮次和执行 Agent。', { exact: true }).waitFor();
        expect(await dispatch.isEnabled()).toBe(true);
      } else if (scenario === 'dispatch-detail') {
        await current.getByText('子任务派发已确认，任务详情暂不可用。', { exact: true }).waitFor();
        await current.evaluate(() => { window.allowDispatchReadback = true; });
        await panel.getByRole('button', { name: '读取子任务详情' }).click();
        await current.getByRole('heading', { name: '合成交付文件', exact: true }).waitFor();
      } else {
        await current.getByText('已确认本轮子任务派发', { exact: true }).waitFor({ timeout: 3500 });
        await panel.getByText('派发与返工历史（3 次）', { exact: true }).click();
        await panel.getByRole('button', { name: '查看子任务详情' }).click();
        await current.getByRole('heading', { name: '合成交付文件', exact: true }).waitFor();
        if (scenario === 'dispatch-lost') {
          const back = current.getByRole('button', { name: '返回上一个任务：合成交付任务' });
          await back.press('Enter');
          await current.getByRole('heading', { name: '合成交付任务', exact: true }).waitFor();
          const history = panel.getByText('派发与返工历史（3 次）', { exact: true }).locator('..');
          const attempts = history.getByLabel('查看执行尝试（只读）');
          await attempts.selectOption('1');
          const previousTask = history.getByRole('button', { name: '查看子任务详情' });
          await current.getByRole('button', { name: '复制任务编号', exact: true }).focus();
          await previousTask.dispatchEvent('click');
          await current.getByRole('heading', { name: '第一轮合成子任务', exact: true }).waitFor();
          await back.press('Enter', { timeout: 2000 });
          expect(await attempts.inputValue()).toBe('1');
          await expectFocusInView(previousTask);
        }
      }
      expect(await current.evaluate(() => window.dispatchWrites)).toEqual([{
        handoffId: 'fixture-task', action: 'dispatch', stepId: 'fixture-step', attempt: 2, agentId: 'fixture-agent',
      }]);
      await current.close();
    }
    for (const scenario of ['dispatch-held', 'review-held']) {
      const isReview = scenario === 'review-held';
      const current = await openTodo(scenario, 720);
      await current.getByRole('button', { name: /^全部任务/ }).press('Enter');
      await current.getByRole('region', { name: '任务筛选结果' }).locator('article').filter({ hasText: '合成交付任务' })
        .getByRole('button', { name: '查看任务：合成交付任务', exact: true }).press('Enter', { timeout: 4500 });
      await current.locator('.current-task-record > summary').press('Enter');
      const panel = current.getByRole('region', { name: '目标工作流' });
      if (isReview) await panel.getByLabel('独立复核人').selectOption('fixture-reviewer');
      const submit = panel.getByRole('button', { name: isReview ? '创建独立复核任务' : '派发子任务', exact: true });
      const check = panel.getByRole('button', { name: isReview ? '核对复核分配' : '核对派发状态', exact: true });
      await current.clock.install();
      await submit.press('Enter');
      await expect.poll(() => current.evaluate(() => typeof window.finishHeldAssignment)).toBe('function');
      await panel.getByRole('status').filter({ hasText: isReview ? '正在创建独立复核任务' : '正在派发子任务' }).waitFor();
      await current.clock.fastForward(15_100);
      await expectFocusInView(check);
      expect(await submit.isDisabled()).toBe(true);
      expect(await current.evaluate(() => window.fixture.reads)).toBe(1);
      await current.evaluate(() => { window.holdNextWorkflowRead = true; });
      await check.press('Enter');
      await panel.getByRole('status').filter({ hasText: isReview ? '正在核对复核分配' : '正在核对派发状态' }).waitFor();
      await expect.poll(() => current.evaluate(() => typeof window.finishHeldWorkflow)).toBe('function');
      await current.clock.fastForward(15_100);
      await expectFocusInView(check);
      if (isReview) await current.evaluate(() => { window.holdNextAssignmentDetail = true; });
      await check.press('Enter');
      if (isReview) {
        await expect.poll(() => current.evaluate(() => typeof window.finishHeldAssignmentDetail)).toBe('function');
        await current.clock.fastForward(15_100);
        const readDetails = panel.getByRole('button', { name: '读取复核任务详情', exact: true });
        await expectFocusInView(readDetails);
        await readDetails.press('Enter');
      }
      const view = panel.getByRole('button', { name: isReview ? '查看复核任务' : '查看子任务启动条件', exact: true });
      await expectFocusInView(view);
      await current.evaluate(() => {
        window.finishHeldAssignment();
        window.finishHeldWorkflow();
        window.finishHeldAssignmentDetail?.();
      });
      await view.press('Enter');
      await current.getByRole('heading', { name: isReview ? '本轮合成复核任务' : '合成交付文件', exact: true }).waitFor();
      expect(await current.evaluate(() => window.dispatchWrites.length + window.reviewWrites.length)).toBe(1);
      await current.close();
    }
    for (const scenario of ['rework-link-current', 'rework-link-mismatch', 'rework-link-legacy']) {
      const compact = scenario !== 'rework-link-legacy';
      const current = await openTask(scenario, compact);
      const panel = current.getByRole('region', { name: '返工与复核：核对交付' });
      const source = panel.getByRole('button', { name: '查看任务', exact: true });
      await source.press('Enter');
      const linked = current.getByRole('heading', { name: '回执绑定的合成返工复核', exact: true });
      if (scenario === 'rework-link-mismatch') {
        await current.getByText('任务归属与返工回执不一致。', { exact: true }).waitFor({ timeout: 3000 });
        expect(await linked.count()).toBe(0);
      } else {
        await linked.waitFor({ timeout: 3000 });
        const back = current.getByRole('button', { name: '返回上一个任务：合成交付任务' });
        await back.press('Enter', { timeout: 3000 });
        await current.getByRole('heading', { name: '合成交付任务', exact: true }).waitFor();
        await expect.poll(() => source.evaluate(el => el === document.activeElement)).toBe(true);
        expect(await back.count()).toBe(0);
      }
      expect(await current.evaluate(() => window.reviewDetailReads)).toEqual(compact ? [['fixture-task'], ['fixture-task', 'fixture-rework-task']] : []);
      expect(await current.evaluate(() => ({ full: window.workspaceReads.full, direct: window.workspaceReads.handoffs,
        mutations: window.unexpectedReworkActions ?? [] })))
        .toEqual({ full: compact ? 0 : 1, direct: compact ? [] : ['fixture-rework-task'], mutations: [] });
      await current.close();
    }
  }), 60_000);
