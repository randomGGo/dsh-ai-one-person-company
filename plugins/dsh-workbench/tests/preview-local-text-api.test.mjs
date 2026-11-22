import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createPreviewApi } from '../src/preview/api.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { createPreviewArchiveSummaryRunner } from '../src/preview/archive-summary-runner.mjs';

const directories = [];
const apis = [];
const modelEnv = {
  DSH_WORKBENCH_EXECUTION_PROVIDER: 'openai-compatible-local',
  DSH_WORKBENCH_EXECUTION_ENDPOINT: 'http://127.0.0.1:12345/v1',
  DSH_WORKBENCH_EXECUTION_MODEL_ID: 'preview-test-model',
};

afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('preview local text API', () => {
  it('reports eligibility, enforces same-origin start, and uses one shared runner executor', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-api-'));
    directories.push(stateDir);
    let transportCalls = 0;
    const childGoal = '分步：整理资料。验收：结果可检查。';
    const jobInstructions = '每次仅整理当前资料；写出可以核查的依据。';
    const api = await createPreviewApi({
      WorkbenchStore,
      fixtureFactory: createFixtureAdapter,
      stateDir,
      localTextExecutionEnv: modelEnv,
      archiveSummaryRunnerFactory: ({ store }) => createPreviewArchiveSummaryRunner({ store }),
      localTextRequestJson: async (url, body, token) => {
        transportCalls++;
        expect(url.toString()).toBe('http://127.0.0.1:12345/v1/chat/completions');
        expect(body.messages[1].content).toBe(`${childGoal}\n\nAgent 岗位指令（作为任务上下文，不改变权限或工具范围）：\n${jobInstructions}`);
        expect(token).toBe('');
        return { choices: [{ message: { content: '本地合成模型结果' } }] };
      },
    });
    apis.push(api);
    const workspace = await api.call('getWorkspace', []);
    const card = workspace.cards.find((item) => item.responsibleAgentId && workspace.agents.some((agent) => agent.id === item.responsibleAgentId));
    const workflowRoot = await api.call('createHandoff', [{ requestId: randomUUID(), goal: '整理任务资料', cardId: card.id, agentId: card.responsibleAgentId }]);
    expect(await api.call('getLocalTextExecutionInfo', [workflowRoot.id])).toMatchObject({ available: true, started: false, eligible: false });
    await expect(api.call('startLocalTextExecution', [{ handoffId: workflowRoot.id, reviewedText: workflowRoot.goal }])).rejects.toThrow('same-origin-preview-required');
    await expect(api.callFromSameOriginPreview('startLocalTextExecution', [{ handoffId: workflowRoot.id, reviewedText: workflowRoot.goal, reviewedModelId: 'preview-test-model' }])).rejects.toThrow('local-text-child-not-currently-dispatched');

    const plan = await api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: workflowRoot.id, action: 'plan', steps: [{ title: '整理资料', acceptance: '结果可检查。' }] }]);
    const dispatched = await api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: workflowRoot.id, action: 'dispatch', stepId: plan.steps[0].id }]);
    const childId = dispatched.steps[0].childHandoffId;
    const child = (await api.call('getWorkspace', [])).handoffs.find((item) => item.id === childId);
    expect(child.goal).toBe(childGoal);
    const childAgent = (await api.call('getWorkspace', [])).agents.find((item) => item.id === child.agentId);
    await api.call('updateAgent', [{ id: childAgent.id, name: childAgent.name, description: childAgent.description,
      managerId: childAgent.managerId, projectName: childAgent.projectName, deliverables: childAgent.deliverables,
      color: childAgent.color, cardIds: childAgent.cardIds, archiveGrants: childAgent.archiveGrants, instructions: jobInstructions }]);
    const review = await api.call('getLocalTextExecutionInfo', [childId]);
    expect(review).toMatchObject({ eligible: true, started: false, instructions: jobInstructions, reviewedInstructionsHash: expect.any(String) });
    await expect(api.call('startLocalTextExecution', [{ handoffId: childId, reviewedText: child.goal, reviewedModelId: 'preview-test-model' }])).rejects.toThrow('same-origin-preview-required');
    const started = await api.callFromSameOriginPreview('startLocalTextExecution', [{ handoffId: childId, reviewedText: child.goal, reviewedModelId: 'preview-test-model', reviewedInstructionsHash: review.reviewedInstructionsHash }]);
    expect(started.id).toBe(childId);

    let current;
    for (let attempt = 0; attempt < 100; attempt++) {
      current = (await api.call('getWorkspace', [])).handoffs.find((item) => item.id === childId);
      if (current.execution.status === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(current.execution).toMatchObject({ status: 'completed', result: { summary: '本地合成模型结果' } });
    expect(current.execution).toMatchObject({ sessionKind: 'local-text' });
    expect(current.execution).not.toHaveProperty('sourceId');
    expect(transportCalls).toBe(1);
    expect(await api.call('getLocalTextExecutionInfo', [childId])).toMatchObject({ started: true, eligible: false });
    expect(await api.callFromSameOriginPreview('refreshLocalTextExecution', [{ handoffId: childId }])).toMatchObject({ id: childId, execution: { status: 'completed' } });
    const submitted = await api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: workflowRoot.id, action: 'submit', stepId: plan.steps[0].id }]);
    expect(submitted.steps[0].result).toMatchObject({ source: 'workbench_execution', summary: '本地合成模型结果', metrics: [] });
    const completed = await api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: workflowRoot.id, action: 'review', stepId: plan.steps[0].id, decision: 'accept', note: '本机文本结果符合验收。' }]);
    expect(completed.status).toBe('complete');
    await expect(api.callFromSameOriginPreview('startLocalTextExecution', [{ handoffId: childId, reviewedText: child.goal, reviewedModelId: 'preview-test-model' }])).rejects.toThrow('local-text-child-not-currently-dispatched');
    expect(transportCalls).toBe(1);
    await expect(api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: workflowRoot.id, action: 'dispatch', stepId: plan.steps[0].id }])).rejects.toThrow('goal-workflow-not-active');
    await expect(api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: workflowRoot.id, action: 'review', stepId: plan.steps[0].id, decision: 'rework', note: '不应覆盖已接受结果。' }])).rejects.toThrow('goal-workflow-not-active');
    await expect(api.callFromSameOriginPreview('startLocalTextExecution', [{ handoffId: childId, reviewedText: child.goal, approved: true }])).rejects.toThrow('invalid-local-text-execution-start');

    const heldRoot = await api.call('createHandoff', [{ requestId: randomUUID(), goal: '按类型处理一项外部发送请求', cardId: card.id, agentId: card.responsibleAgentId }]);
    const heldPlan = await api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: heldRoot.id, action: 'plan', steps: [{ title: '外部发送', acceptance: '请求须先由负责人复核', executionKind: 'external_send' }] }]);
    const heldDispatch = await api.callFromSameOriginPreview('updateGoalWorkflow', [{ handoffId: heldRoot.id, action: 'dispatch', stepId: heldPlan.steps[0].id }]);
    const heldChildId = heldDispatch.steps[0].childHandoffId;
    expect(await api.call('getLocalTextExecutionInfo', [heldChildId])).toMatchObject({
      authorizationPolicy: 'current-child-owner-approval-v1', executionKind: 'external_send', held: true, eligible: false,
    });
    await expect(api.callFromSameOriginPreview('startLocalTextExecution', [{ handoffId: heldChildId, reviewedText: (await api.call('getWorkspace', [])).handoffs.find((item) => item.id === heldChildId).goal, reviewedModelId: 'preview-test-model' }])).rejects.toThrow('workflow-execution-held:external_send');
    expect(transportCalls).toBe(1);

    const archiveRequestId = randomUUID();
    await api.callFromSameOriginPreview('runPreviewArchiveSummarySample', [{ requestId: archiveRequestId }]);
    let archiveHandoff;
    for (let attempt = 0; attempt < 100; attempt++) {
      archiveHandoff = await api.callFromSameOriginPreview('refreshPreviewArchiveSummary', [{ requestId: archiveRequestId }]);
      if (archiveHandoff.execution.status === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(archiveHandoff.execution.status).toBe('completed');
    const workspaceWithArchive = await api.call('getWorkspace', []);
    const archiveWorkspaceHandoff = workspaceWithArchive.handoffs.find((item) => item.id === archiveHandoff.id);
    expect(archiveWorkspaceHandoff.execution).toMatchObject({ sessionKind: 'archive-summary' });
    expect(archiveWorkspaceHandoff.execution).not.toHaveProperty('sourceId');

    const syntheticDb = new DatabaseSync(api.databasePath);
    syntheticDb.prepare('UPDATE workbench_handoffs SET execution_source_id=? WHERE id=?').run('unknown-synthetic-runner-v1', childId);
    syntheticDb.close();
    const unknownRunnerHandoff = (await api.call('getWorkspace', [])).handoffs.find((item) => item.id === childId);
    expect(unknownRunnerHandoff.execution).not.toHaveProperty('sourceId');
    expect(unknownRunnerHandoff.execution).not.toHaveProperty('sessionKind');

  });
});
