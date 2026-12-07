import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { parseExecutionOutput } from '../src/host/execution.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';
import { goalWorkflowPlanDigest } from '../src/shared/goal-workflow-plan.mjs';
import { goalWorkflowRoleGuideCriterion } from '../src/shared/goal-workflow-acceptance.mjs';
import { teamRoleGuide } from '../src/shared/team-workflows.mjs';
import { WorkflowRoleGuideSnapshot } from '../src/client/TaskDeliverablesPanel.jsx';

const resources = [];
afterEach(() => {
  for (const { store, stateDir } of resources.splice(0)) {
    store.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

async function fixture({ goal = 'Synthetic software delivery', stepTitle = 'Write a result file', acceptance = 'File exists\nContents match the requirement',
  acceptanceScenarios, acceptanceRoleGuides, steps = null, ceoPlan = false, checkOriginalGoal = false } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-task-context-'));
  const store = new WorkbenchStore(stateDir);
  resources.push({ store, stateDir });
  const card = store.saveCard({ title: 'Synthetic software project', projectName: 'Synthetic project' });
  const worker = await store.createAgent({ name: 'Synthetic implementer', projectName: card.projectName });
  const reviewer = await store.createAgent({ name: 'Synthetic independent reviewer', projectName: card.projectName });
  store.saveCard({ ...card, responsibleAgentId: worker.id });
  const root = store.createHandoff({ requestId: randomUUID(), goal, cardId: card.id, agentId: worker.id });
  const workflow = createGoalWorkflowService(store);
  const planSteps = steps ?? [{ title: stepTitle, acceptance, ...(acceptanceScenarios ? { acceptanceScenarios } : {}),
    ...(acceptanceRoleGuides ? { acceptanceRoleGuides } : {}) }];
  const plan = ceoPlan ? workflow.planFromCeo(root.id, planSteps, { checkOriginalGoal })
    : workflow.update({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized', steps: planSteps });
  const step = plan.steps[0];
  const start = (id, sessionId = randomUUID()) => {
    const requestId = randomUUID();
    const grant = store.getNativeTextAuthorization(id);
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=?,execution_prompt_intent_at=?,execution_prompt_intent_authorization_id=?,execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=? WHERE id=?")
      .run(sessionId, requestId, new Date().toISOString(), grant?.authorizationId ?? null, grant ? sessionId : null, grant ? requestId : null, id);
    return { handoff: store.getHandoff(id), sessionId, requestId };
  };
  const dispatch = (stepId = step.id) => workflow.update({ handoffId: root.id, action: 'dispatch', stepId }).steps
    .find((item) => item.id === stepId).childHandoffId;
  const complete = (id, summary, stepId = step.id) => {
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?")
      .run(JSON.stringify({ version: 1, summary, metrics: [] }), id);
    workflow.update({ handoffId: root.id, action: 'submit', stepId });
  };
  return { store, root, worker, reviewer, workflow, step, steps: plan.steps, start, dispatch, complete };
}

it.each([['开发一个订单管理系统', 'reviewer'], ['用已有的新钓场实拍素材剪成片', 'contentReviewer']])(
  'carries the saved version of %s into execution and independent review', async (goal, roleKey) => {
    const guide = teamRoleGuide(roleKey);
    const criterion = goalWorkflowRoleGuideCriterion(guide);
    const f = await fixture({ goal, acceptance: criterion, acceptanceRoleGuides: [{ criterion, roleKey, version: guide.version }] });
    const plan = f.workflow.get(f.root.id);
    expect(plan.steps[0].acceptanceItems[0]).toMatchObject({ criterion, roleGuide: guide });
    const markup = renderToStaticMarkup(createElement(WorkflowRoleGuideSnapshot, { guide: plan.steps[0].acceptanceItems[0].roleGuide }));
    expect(markup).toContain(`已保存的岗位指南 · ${guide.roleLabel} v1`);
    expect(markup).toContain(guide.escalation);
    const changed = structuredClone(plan);
    changed.steps[0].acceptanceItems[0].roleGuide.deliverable = 'other version';
    expect(goalWorkflowPlanDigest(changed)).not.toBe(goalWorkflowPlanDigest(plan));
    const child = f.dispatch();
    const executing = JSON.parse(f.workflow.getTaskContextForPrompt(f.start(child)).split('\n')[1]);
    expect(executing.acceptanceItems[0].roleGuide).toEqual(guide);
    f.complete(child, 'Synthetic result awaits review');
    const assignment = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: f.step.id, reviewerAgentId: f.reviewer.id });
    const reviewing = JSON.parse(f.workflow.getTaskContextForPrompt(f.start(assignment.reviewHandoffId)).split('\n')[1]);
    expect(reviewing.acceptanceItems).toEqual(executing.acceptanceItems);
  },
);

it('rejects incompatible roles, changed guide versions, and relabelled criteria at the plan boundary', async () => {
  const goal = '开发一个订单管理系统';
  const guide = teamRoleGuide('reviewer');
  const unrelated = teamRoleGuide('contentReviewer');
  for (const [criterion, roleKey, version] of [
    [goalWorkflowRoleGuideCriterion(unrelated), unrelated.roleKey, unrelated.version],
    [goalWorkflowRoleGuideCriterion(guide), guide.roleKey, guide.version + 1],
    ['手工改写的验收项', guide.roleKey, guide.version],
  ]) {
    await expect(fixture({ goal, acceptance: criterion, acceptanceRoleGuides: [{ criterion, roleKey, version }] }))
      .rejects.toThrow('invalid-goal-workflow-acceptance-role-guides');
  }
});

it('keeps long CEO acceptance in executor and independent reviewer context', async () => {
  const checks = Array.from({ length: 9 }, (_, index) => `第${index + 1}项验收${'合成要求'.repeat(15)}`);
  const f = await fixture({ ceoPlan: true, acceptance: checks.join('\n') });
  const child = f.dispatch();
  expect(f.store.getHandoff(child).goal.length).toBeLessThan(500);
  const executing = JSON.parse(f.workflow.getTaskContextForPrompt(f.start(child)).split('\n')[1]);
  expect(executing.acceptanceItems.map(item => item.criterion)).toEqual(checks);
  f.complete(child, 'Synthetic result awaits review');
  const assignment = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: f.step.id, reviewerAgentId: f.reviewer.id });
  expect(f.store.getHandoff(assignment.reviewHandoffId).goal.length).toBeLessThan(500);
  const reviewing = JSON.parse(f.workflow.getTaskContextForPrompt(f.start(assignment.reviewHandoffId)).split('\n')[1]);
  expect(reviewing.acceptanceItems).toEqual(executing.acceptanceItems);
});

it('makes an omitted original requirement independently reviewable on a single automated text deliverable', async () => {
  const goal = '交付操作卡，写明运行环境和启动入口，说明等待退出时如何处理。';
  const f = await fixture({ goal, ceoPlan: true, checkOriginalGoal: true, acceptance: '写明启动入口' });
  const [planned, originalGoal] = f.step.acceptanceItems;
  expect(planned.criterion).toBe('写明启动入口');
  expect(originalGoal.criterion).toContain('原始交办');
  expect(f.step.acceptance).toBe(`写明启动入口\n${originalGoal.criterion}`);
  const child = f.dispatch();
  f.complete(child, '打开维护包中的启动入口。');
  const assignment = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: f.step.id, reviewerAgentId: f.reviewer.id });
  const context = JSON.parse(f.workflow.getTaskContextForPrompt(f.start(assignment.reviewHandoffId)).split('\n')[1]);
  expect(context.acceptanceItems).toEqual([planned, originalGoal]);
  const input = { handoffId: f.root.id, action: 'review', stepId: f.step.id, attempt: context.attempt, resultDigest: context.resultDigest };
  const listedCheck = { itemId: planned.id, status: 'passed', evidence: '已经写明启动入口。' };
  expect(() => f.workflow.update({ ...input, decision: 'accept', note: '方案内验收已通过。', checks: [listedCheck] }))
    .toThrow('goal-workflow-review-result-binding-required');
  const returned = f.workflow.update({ ...input, decision: 'rework', note: '补充运行环境和等待退出的操作。',
    checks: [listedCheck, { itemId: originalGoal.id, status: 'rework', evidence: '正文漏掉了运行环境和等待退出。' }] });
  expect(returned.steps[0].status).toBe('rework');
  expect(returned.steps[0].review.checks.at(-1)).toMatchObject({ itemId: originalGoal.id, status: 'rework' });
});

it.each([
  { kind: 'multiple work stages', steps: [{ title: '准备文稿', acceptance: '准备资料' }, { title: '完成文稿', acceptance: '交付正文' }] },
  { kind: 'file delivery', steps: [{ title: '保存文稿', acceptance: '有目标文件', executionKind: 'file_write', requiredFiles: ['guide.md'] }] },
])('keeps $kind on the original criteria', async ({ steps }) => {
  const f = await fixture({ ceoPlan: true, checkOriginalGoal: true, steps });
  expect(f.steps.map(step => step.acceptanceItems.map(item => item.criterion))).toEqual(steps.map(step => [step.acceptance]));
});

it('binds dispatch-time scenarios and later evidence to the same acceptance item', async () => {
  const scenario = { input: 'empty synthetic order list', action: 'calculate totals', expected: 'show no orders' };
  const f = await fixture({ acceptance: 'Handles empty orders', acceptanceScenarios: [{ criterion: 'Handles empty orders', ...scenario }] });
  const initial = f.workflow.get(f.root.id);
  const planDigest = goalWorkflowPlanDigest(initial);
  const modified = structuredClone(initial);
  modified.steps[0].acceptanceItems[0].scenario.expected = 'show a validation error';
  expect(goalWorkflowPlanDigest(modified)).not.toBe(planDigest);
  const child = f.dispatch();
  const executing = JSON.parse(f.workflow.getTaskContextForPrompt(f.start(child)).split('\n')[1]);
  expect(executing.acceptanceItems[0]).toMatchObject({ scenario });
  f.complete(child, 'Synthetic result awaits review');
  const assignment = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: f.step.id, reviewerAgentId: f.reviewer.id });
  const reviewing = JSON.parse(f.workflow.getTaskContextForPrompt(f.start(assignment.reviewHandoffId)).split('\n')[1]);
  expect(reviewing.acceptanceItems).toEqual(executing.acceptanceItems);
  const recorded = f.workflow.update({ handoffId: f.root.id, action: 'review', stepId: f.step.id,
    decision: 'pending_verification', note: 'Run record not available', attempt: reviewing.attempt, resultDigest: reviewing.resultDigest,
    checks: [{ itemId: reviewing.acceptanceItems[0].id, status: 'pending_verification', evidence: 'No runtime result', runEvidence: { status: 'not_run' } }] });
  expect(goalWorkflowPlanDigest(recorded)).toBe(planDigest);
  expect(recorded.steps[0].review.checks[0]).toMatchObject({ itemId: executing.acceptanceItems[0].id, runEvidence: { status: 'not_run' } });
  await expect(fixture({ acceptance: 'Handles empty orders', acceptanceScenarios: [{ criterion: 'Different criterion', ...scenario }] }))
    .rejects.toThrow('invalid-goal-workflow-acceptance-scenarios');
});

it('tells the executor that result JSON follows real work and reports only authorized evidence', async () => {
  const f = await fixture({ steps: [{ title: 'Write a result file', acceptance: 'File exists',
    executionKind: 'file_write', requiredFiles: ['result.txt'] }] });
  const child = f.dispatch();
  const context = f.workflow.getTaskContextForPrompt(f.start(child));
  expect(JSON.parse(context.split('\n')[1])).toMatchObject({ role: 'executor', title: 'Write a result file' });
  expect(context).toContain('必须先实际完成验收条件，再返回最终JSON');
  expect(context).toContain('JSON只是结果封装，不会执行任务或保存文件');
  expect(context).toContain('测试脚本存在或模型叙述当作文件落地/测试已运行的证据');
  expect(context).toContain('目标不明确或工具未获授权时停止并如实报告阻塞');
  expect(context).toContain('成功写入并回读确认必交文件后，下一步直接返回最终JSON');
  expect(context).toContain('把它写为未验证并提交已完成的部分');
  expect(context).toContain('独立复核及其意见由后续复核任务完成');
});

it('freezes only the accepted immediate predecessor summary into the matching executor attempt', async () => {
  const f = await fixture({ goal: 'Deliver the synthetic project in two steps', steps: [
    { title: 'Prepare the interface', acceptance: 'Interface output is ready' },
    { title: 'Connect the interface', acceptance: 'Connection uses the accepted interface output' },
  ] });
  const [first, second] = f.steps;
  f.store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(card_id, rel_path))');
  const firstHandoff = f.dispatch(first.id);
  const provider = 'synthetic', model = 'synthetic';
  const authorizeText = handoffId => {
    const preview = f.store.previewNativeTextAuthorization({ handoffId, provider, model });
    return f.store.issueNativeTextAuthorization({ handoffId, authorizationId: randomUUID(), provider, model,
      modelSelection: preview.modelSelection, snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest,
      expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: false }),
      expiresAt: Date.now() + 60_000, maxModelRequests: 2, allowArchiveExcerpts: false, allowDshFileTools: false });
  };
  const plainTextGrant = authorizeText(firstHandoff);
  const firstInput = f.start(firstHandoff);
  const firstSummary = 'Accepted interface contract. Include the test cases and the recorded outcome.\n'.repeat(40).trim();
  const executionResult = JSON.stringify({ version: 1, summary: firstSummary, metrics: [] });
  expect(firstSummary.length).toBeGreaterThan(2000);
  const firstSnapshot = firstInput.handoff.snapshot;
  expect(parseExecutionOutput(executionResult, firstSnapshot)).toEqual({ summary: firstSummary, metrics: [] });
  expect(() => parseExecutionOutput(executionResult, { ...firstSnapshot, workflowContext: null })).toThrow();
  expect(() => parseExecutionOutput(JSON.stringify({ version: 1, summary: 'x'.repeat(4001), metrics: [] }), firstSnapshot)).toThrow();
  f.complete(firstHandoff, firstSummary, first.id);
  const reviewAssignment = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: first.id,
    reviewerAgentId: f.reviewer.id });
  const reviewInput = f.start(reviewAssignment.reviewHandoffId);
  const reviewPacket = JSON.parse(f.workflow.getTaskContextForPrompt(reviewInput).split('\n')[1]);
  expect(reviewPacket.result.summary).toBe(firstSummary);
  f.workflow.update({ handoffId: f.root.id, action: 'review', stepId: first.id, decision: 'accept', note: 'Synthetic output accepted',
    attempt: reviewPacket.attempt, resultDigest: reviewPacket.resultDigest,
    checks: reviewPacket.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: 'Synthetic acceptance evidence' })) });
  expect(() => f.workflow.getTaskContextForPrompt(reviewInput)).toThrow('goal-workflow-task-context-stale');

  const nextHandoff = f.dispatch(second.id);
  authorizeText(nextHandoff);
  const nextInput = f.start(nextHandoff);
  const nextPacket = JSON.parse(f.workflow.getTaskContextForPrompt(nextInput).split('\n')[1]);
  expect(nextPacket).toMatchObject({ goal: f.root.snapshot.goal, rootHandoffId: f.root.id, stepId: second.id, attempt: 1,
    precedingStep: { id: first.id, attempt: 1, status: 'accepted', summary: firstSummary } });
  expect(nextPacket.precedingStep).not.toHaveProperty('sourceAuthorizationId');
  expect(nextPacket.precedingStep.resultDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(nextPacket.precedingStep).not.toHaveProperty('result');
  expect(nextInput.handoff.snapshot.workflowContext).toEqual(expect.objectContaining({ rootGoal: f.root.snapshot.goal,
    precedingStep: expect.objectContaining({ id: first.id, summary: firstSummary,
      sourceAuthorizationId: plainTextGrant.authorizationId }) }));
  expect(f.workflow.getTaskContextForPrompt(nextInput)).toContain('不授予文件、资料、工具或写入权限');
  expect(f.workflow.getTaskContextForPrompt(nextInput)).toContain('precedingStep.summary 就是本次接手的已复核成果正文');
  expect(f.workflow.getTaskContextForPrompt(nextInput)).toContain('省略“本次仅写文案”“未实际操作”等执行说明');
  expect(f.workflow.getTaskContextForPrompt(nextInput)).toContain('summary 仅含代码；必要的用法写入代码注释');
  f.store.db.prepare("UPDATE workbench_handoffs SET execution_prompt_intent_authorization_id='different-grant' WHERE id=?").run(firstHandoff);
  expect(() => f.workflow.getTaskContextForPrompt(nextInput)).toThrow('goal-workflow-predecessor-grant-changed');
  f.store.db.prepare('UPDATE workbench_handoffs SET execution_prompt_intent_authorization_id=? WHERE id=?')
    .run(plainTextGrant.authorizationId, firstHandoff);
  f.complete(nextHandoff, 'Connected the accepted interface.', second.id);
  const nextReview = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: second.id, reviewerAgentId: f.reviewer.id });
  authorizeText(nextReview.reviewHandoffId);
  const nextReviewInput = f.start(nextReview.reviewHandoffId);
  const reviewContext = f.workflow.getTaskContextForPrompt(nextReviewInput);
  expect(JSON.parse(reviewContext.split('\n')[1])).toMatchObject({
    role: 'reviewer', precedingStep: { ...nextPacket.precedingStep, separateExecutionSession: true },
  });
  expect(JSON.parse(reviewContext.split('\n')[1])).not.toHaveProperty('goal');
  expect(reviewContext).toContain('用它核对接手的来源内容');
  expect(reviewContext).toContain('无法直接粘贴运行的普通文字或 Markdown 围栏属于交付缺陷');
  const setNextSession = f.store.db.prepare('UPDATE workbench_handoffs SET execution_session_id=?,execution_prompt_intent_session_id=? WHERE id=?');
  setNextSession.run(firstInput.sessionId, firstInput.sessionId, nextHandoff);
  const sameSession = JSON.parse(f.workflow.getTaskContextForPrompt(nextReviewInput).split('\n')[1]);
  expect(sameSession.precedingStep.separateExecutionSession).toBe(false);
  setNextSession.run(nextInput.sessionId, null, nextHandoff);
  const unknownSession = JSON.parse(f.workflow.getTaskContextForPrompt(nextReviewInput).split('\n')[1]);
  expect(unknownSession.precedingStep.separateExecutionSession).toBeNull();
  setNextSession.run(nextInput.sessionId, nextInput.sessionId, nextHandoff);

  const row = f.store.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(f.root.id);
  const changed = JSON.parse(row.workflow_json);
  changed.steps[0].result.summary = 'Changed after dispatch';
  changed.steps[0].attempts[0].result.summary = 'Changed after dispatch';
  f.store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?').run(JSON.stringify(changed), f.root.id);
  expect(() => f.workflow.getTaskContextForPrompt(nextReviewInput)).toThrow('goal-workflow-predecessor-result-changed');
});

it('does not forward previous result material when no accepted predecessor exists', async () => {
  const f = await fixture();
  const child = f.dispatch();
  const input = f.start(child);
  const context = f.workflow.getTaskContextForPrompt(input);
  expect(JSON.parse(context.split('\n')[1])).not.toHaveProperty('precedingStep');
  expect(context).toContain('只有经精确Native授权证明上一任务未获档案摘录和DSH文件工具权限时才包含summary');
  expect(f.workflow.getTaskContextForPrompt({ handoff: f.root })).toBeNull();

  const saved = f.store.db.prepare('SELECT workflow_json FROM workbench_goal_workflows WHERE handoff_id=?').get(f.root.id);
  const relation = JSON.parse(saved.workflow_json);
  delete relation.steps[0].attempts[0].workflowContextDigest;
  f.store.db.prepare('UPDATE workbench_goal_workflows SET workflow_json=? WHERE handoff_id=?')
    .run(JSON.stringify(relation), f.root.id);
  const legacyHandoff = f.store.getHandoff(child);
  delete legacyHandoff.snapshot.workflowContext;
  f.store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?').run(JSON.stringify(legacyHandoff.snapshot), child);
  const legacyInput = { ...input, handoff: f.store.getHandoff(child) };
  const legacyContext = f.workflow.getTaskContextForPrompt(legacyInput);
  expect(JSON.parse(legacyContext.split('\n')[1])).not.toHaveProperty('goal');
  expect(JSON.parse(legacyContext.split('\n')[1])).toMatchObject({ role: 'executor', title: 'Write a result file' });
});

it('keeps an accepted predecessor metadata-only when its exact Native grant is absent', async () => {
  const f = await fixture({ steps: [
    { title: 'Prepare restricted material', acceptance: 'Prepared material is ready' },
    { title: 'Use accepted material', acceptance: 'Uses accepted material' },
  ] });
  const [first, second] = f.steps;
  const firstHandoff = f.dispatch(first.id);
  f.start(firstHandoff);
  f.complete(firstHandoff, 'Do not copy this unproven summary into another Agent prompt', first.id);
  const assignment = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: first.id, reviewerAgentId: f.reviewer.id });
  const reviewInput = f.start(assignment.reviewHandoffId);
  const review = JSON.parse(f.workflow.getTaskContextForPrompt(reviewInput).split('\n')[1]);
  f.workflow.update({ handoffId: f.root.id, action: 'review', stepId: first.id, decision: 'accept', note: 'Accepted for workflow',
    attempt: review.attempt, resultDigest: review.resultDigest,
    checks: review.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: 'Synthetic acceptance evidence' })) });
  const secondHandoff = f.dispatch(second.id);
  const packet = JSON.parse(f.workflow.getTaskContextForPrompt(f.start(secondHandoff)).split('\n')[1]);
  expect(packet.precedingStep).toMatchObject({ id: first.id, attempt: 1, status: 'accepted' });
  expect(packet.precedingStep.resultDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(packet.precedingStep).not.toHaveProperty('summary');
  expect(JSON.stringify(packet)).not.toContain('Do not copy this unproven summary');
});

it('gives a CEO root task a planning entry and eligible employee identities without starting work', async () => {
  const f = await fixture();
  ensureDefaultOrganization(f.store);
  const card = f.store.getCard(f.root.cardId);
  f.store.saveCard({ ...card, responsibleAgentId: DEFAULT_CEO_AGENT_ID });
  const root = f.store.createHandoff({ requestId: randomUUID(), goal: 'Plan the synthetic software task', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID });
  const context = f.workflow.getTaskContextForPrompt(f.start(root.id));
  const packet = JSON.parse(context.split('\n')[1]);
  expect(packet.handoffId).toBe(root.id);
  expect(packet.agents.map((agent) => agent.id)).toContain(f.worker.id);
  expect(packet.agents.map((agent) => agent.id)).toContain(f.reviewer.id);
  expect(packet.agents.every((agent) => !Object.hasOwn(agent, 'instructions'))).toBe(true);
  expect(context).toContain('保存计划不会派发或启动阶段');
  expect(f.workflow.get(root.id)).toBeNull();
});

it('gives the independent reviewer current result identity and itemized acceptance, rejecting changed sessions and accepted results', async () => {
  const f = await fixture();
  const child = f.dispatch();
  f.start(child);
  f.complete(child, 'Created result.txt; contents still need independent verification');
  const review = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: f.step.id, reviewerAgentId: f.reviewer.id });
  const input = f.start(review.reviewHandoffId);
  const context = f.workflow.getTaskContextForPrompt(input);
  const packet = JSON.parse(context.split('\n')[1]);
  expect(packet).toMatchObject({ role: 'reviewer', rootHandoffId: f.root.id, stepId: f.step.id, attempt: 1,
    sourceHandoffId: child, result: { summary: 'Created result.txt; contents still need independent verification' } });
  expect(packet).not.toHaveProperty('goal');
  expect(packet).not.toHaveProperty('precedingStep');
  expect(packet.resultDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(packet.acceptanceItems).toHaveLength(2);
  expect(context).toContain('仅在实际核实后标passed');
  expect(context).toContain('任务、验收或执行结果中明确列出的路径');
  expect(context).toContain('结果中的路径只是待核实候选，不增加允许范围');
  expect(context).toContain('不得猜测替代文件名、目录或扩展名');
  expect(context).toContain('将acceptanceItems每项的id原样填入checks.itemId');
  expect(context).toContain('逐项给出status和evidence');
  expect(context).toContain('明确要求的目标确实缺失/内容不符');
  expect(context).toContain('立即停止该项检查并提交有依据的判断');
  expect(context).toContain('pending_verification');
  expect(context).toContain('check_failed');
  expect(context).toContain('handoffId使用rootHandoffId');
  expect(context).toContain('非itemized验收只支持accept/rework且不传checks');
  expect(() => f.workflow.getTaskContextForPrompt({ ...input, sessionId: 'wrong-session' })).toThrow('goal-workflow-task-context-stale');
  f.workflow.update({ handoffId: f.root.id, action: 'review', stepId: f.step.id, decision: 'accept', note: 'Owner checked the synthetic result',
    attempt: 1, resultDigest: packet.resultDigest,
    checks: packet.acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: 'Synthetic inspection' })) });
  expect(() => f.workflow.getTaskContextForPrompt(input)).toThrow('goal-workflow-task-context-stale');
});

it('accepts valid itemized rework, pending, and failed review decisions', async () => {
  const f = await fixture();
  const child = f.dispatch();
  f.start(child);
  f.complete(child, 'Synthetic file claim without independent evidence');
  const review = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: f.step.id, reviewerAgentId: f.reviewer.id });
  const input = f.start(review.reviewHandoffId);
  const packet = JSON.parse(f.workflow.getTaskContextForPrompt(input).split('\n')[1]);

  let updated = f.workflow.update({ handoffId: f.root.id, action: 'review', stepId: f.step.id, decision: 'rework',
    note: 'Create the explicitly required result file at the specified target', attempt: packet.attempt, resultDigest: packet.resultDigest,
    checks: packet.acceptanceItems.map((item, index) => ({ itemId: item.id, status: index === 0 ? 'rework' : 'passed',
      evidence: 'The explicitly listed target was checked and absent' })) });
  expect(updated.steps[0].review.decision).toBe('rework');
  expect(updated.steps[0].review.checks[0]).toMatchObject({ itemId: packet.acceptanceItems[0].id, status: 'rework' });

  const pendingFixture = await fixture();
  const pendingChild = pendingFixture.dispatch();
  pendingFixture.start(pendingChild);
  pendingFixture.complete(pendingChild, 'Synthetic file claim without independent evidence');
  const pendingAssignment = pendingFixture.workflow.update({ handoffId: pendingFixture.root.id, action: 'assign-review',
    stepId: pendingFixture.step.id, reviewerAgentId: pendingFixture.reviewer.id });
  const pendingInput = pendingFixture.start(pendingAssignment.reviewHandoffId);
  const pendingPacket = JSON.parse(pendingFixture.workflow.getTaskContextForPrompt(pendingInput).split('\n')[1]);
  const pendingChecks = (status) => pendingPacket.acceptanceItems.map((item) => ({ itemId: item.id, status, evidence: 'Synthetic review evidence' }));

  updated = pendingFixture.workflow.update({ handoffId: pendingFixture.root.id, action: 'review', stepId: pendingFixture.step.id, decision: 'pending_verification',
    note: 'The explicitly required target was not available to inspect', attempt: pendingPacket.attempt, resultDigest: pendingPacket.resultDigest,
    checks: pendingChecks('pending_verification') });
  expect(updated.steps[0].review.decision).toBe('pending_verification');
  updated = pendingFixture.workflow.update({ handoffId: pendingFixture.root.id, action: 'review', stepId: pendingFixture.step.id, decision: 'check_failed',
    note: 'The review mechanism failed to inspect the required target', attempt: pendingPacket.attempt, resultDigest: pendingPacket.resultDigest,
    checks: pendingPacket.acceptanceItems.map((item, index) => ({ itemId: item.id,
      status: index === 0 ? 'check_failed' : 'pending_verification', evidence: 'Synthetic target observation' })) });
  expect(updated.steps[0].review.decision).toBe('check_failed');
});

it('carries the prior independent rework feedback and result into the next execution without reusing the old reviewer assignment', async () => {
  const f = await fixture();
  const first = f.dispatch();
  f.start(first);
  f.complete(first, 'Initial file contains the wrong value');
  const review = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: f.step.id, reviewerAgentId: f.reviewer.id });
  const oldReview = f.start(review.reviewHandoffId);
  const packet = JSON.parse(f.workflow.getTaskContextForPrompt(oldReview).split('\n')[1]);
  f.workflow.update({ handoffId: f.root.id, action: 'review', stepId: f.step.id, decision: 'rework', note: 'Correct result.txt and recheck its contents',
    attempt: 1, resultDigest: packet.resultDigest,
    checks: packet.acceptanceItems.map((item, index) => ({ itemId: item.id, status: index ? 'rework' : 'passed', evidence: 'Wrong file contents' })) });
  const second = f.dispatch();
  const input = f.start(second);
  const next = JSON.parse(f.workflow.getTaskContextForPrompt(input).split('\n')[1]);
  expect(next).toMatchObject({ role: 'executor', attempt: 2, rework: { previousAttempt: 1,
    previousResult: { summary: 'Initial file contains the wrong value' }, note: 'Correct result.txt and recheck its contents' } });
  expect(next.rework.checks).toHaveLength(2);
  expect(() => f.workflow.getTaskContextForPrompt(oldReview)).toThrow('goal-workflow-task-context-stale');
});

it('does not require files for non-file acceptance criteria', async () => {
  const f = await fixture({ stepTitle: 'Compare two estimates', acceptance: 'Compare the synthetic estimates and explain the difference' });
  const child = f.dispatch();
  const context = f.workflow.getTaskContextForPrompt(f.start(child));
  expect(context).toContain('分析、比较或规划等非文件工作');
  expect(context).toContain('不强制创建文件');
});

it('leaves ordinary tasks unchanged and does not forward discovery-review packets through the generic prompt', async () => {
  const f = await fixture();
  expect(f.workflow.getTaskContextForPrompt({ handoff: f.root })).toBeNull();
  const child = f.dispatch();
  f.start(child);
  f.complete(child, 'Restricted discovery packet');
  const review = f.workflow.update({ handoffId: f.root.id, action: 'assign-review', stepId: f.step.id, reviewerAgentId: f.reviewer.id });
  f.store.db.prepare(`INSERT INTO workbench_goal_workflow_discovery_reviews
    (review_handoff_id,subject_id,packet_digest,source_handoff_id,source_session_id,source_request_id,source_result_digest)
    VALUES (?,?,?,?,?,?,?)`).run(review.reviewHandoffId, 'synthetic-subject', 'synthetic-digest', child, 'source-session', 'source-request', 'result-digest');
  expect(f.workflow.getTaskContextForPrompt(f.start(review.reviewHandoffId))).toBeNull();
});
