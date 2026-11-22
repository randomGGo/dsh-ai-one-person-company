import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowTools } from '../src/host/goal-workflow-tools.mjs';

const stores = [];
const directories = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('goal workflow review tool binding', () => {
  it('derives omitted attempt and digest from the current review assignment and rejects stale or extra fields', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-goal-workflow-review-tool-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    const card = store.saveCard({ title: '合成审核卡', projectName: '合成审核项目', description: '' });
    const executor = await store.createAgent({ name: '合成执行者', projectName: '合成审核项目' });
    const reviewer = await store.createAgent({ name: '合成审核者', projectName: '合成审核项目' });
    store.saveCard({ ...card, responsibleAgentId: executor.id });
    const root = store.createHandoff({ requestId: randomUUID(), goal: '合成审核工具绑定', cardId: card.id, agentId: executor.id });
    let fileDeliveryStatus = 'incomplete';
    let reviewHandoff = null;
    const workflow = createGoalWorkflowService(store, {
      inspectFileDelivery: ({ reviewHandoffId, requiredFiles }) => ({ status: fileDeliveryStatus,
        files: requiredFiles.map((file) => ({ path: file, status: fileDeliveryStatus === 'present' ? 'present' : 'missing' })) }),
      resolveAgentContext: ({ action, handoff, parentHandoff, step, reviewAssignment }) => action === 'review' ? ({
        actorId: reviewer.id, sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
        taskId: handoff.id, role: 'reviewer', handoffId: handoff.id, projectName: parentHandoff.snapshot.card.projectName,
        parentHandoffId: parentHandoff.id, stepId: step.id, attempt: reviewAssignment.attempt, resultDigest: reviewAssignment.result_digest,
      }) : null,
    });
    const planned = workflow.update({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized', steps: [{
      title: '合成文件步骤', acceptance: '文件存在\n验收项对应', requiredFiles: ['agent-preset.mjs'],
      acceptanceScenarios: [{ criterion: '文件存在', input: '合成交付文件', action: '读取', expected: '文件可读取' },
        { criterion: '验收项对应', input: '合成检查条目', action: '核对', expected: '均有关联' }],
    }, {
      title: '另一软件步骤', acceptance: '对应输入',
      acceptanceScenarios: [{ criterion: '对应输入', input: '另一任务的合成样例', action: '核对', expected: '结果对应另一任务' }],
    }] });
    const step = workflow.update({ handoffId: root.id, action: 'dispatch', stepId: planned.steps[0].id }).steps[0];
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_session_id=?,execution_request_id=? WHERE id=?`)
      .run(JSON.stringify({ version: 1, summary: '合成结果', metrics: [] }), 'executor-session', 'executor-request', step.childHandoffId);
    workflow.update({ handoffId: root.id, action: 'submit', stepId: step.id });
    const assigned = workflow.update({ handoffId: root.id, action: 'assign-review', stepId: step.id, reviewerAgentId: reviewer.id });
    reviewHandoff = store.getHandoff(assigned.reviewHandoffId);
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
      .run('reviewer-session', 'reviewer-request', reviewHandoff.id);

    const agent = { id: 'reviewer-session', session: { id: 'reviewer-session' }, ctx: { tools: null } };
    const definitions = new Map();
    agent.ctx.tools = { modeFor: () => 'native', register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get(name, owner) { return owner === agent ? definitions.get(name) : undefined; } };
    const agentRegistry = { get: (id) => id === agent.id ? agent : null };
    store.listAgentSessionUsages = () => [{ taskId: reviewHandoff.id, requestId: 'reviewer-request', sessionId: 'reviewer-session',
      employeeId: reviewer.id, status: 'running' }];
    const factory = createGoalWorkflowTools({ store, goalWorkflow: workflow, agentRegistry, defineTool: (definition) => definition });
    const remove = factory.install(agent, reviewHandoff.id, 'reviewer-request');
    try {
      const definition = definitions.get('workbench_manage_goal_workflow');
      expect(definition.parameters.attempt.description).toContain('Host derives this from the current bound review task');
      expect(definition.parameters.resultDigest.description).toContain('Host derives this from the current bound review task');
      const assignment = workflow.getReviewAssignment(reviewHandoff.id);
      const checks = planned.steps[0].acceptanceItems.map((item) => ({ itemId: item.id, status: 'passed', evidence: '合成证据' }));
      const execute = (args) => definition.execute(args, { agent, name: definition.name });
      const scoped = JSON.parse((await execute({ operation: 'read', handoffId: root.id })).result);
      expect(scoped.steps[0].acceptanceItems[0].scenario.input).toBe('合成交付文件');
      expect(scoped.steps[1].acceptanceItems[0]).toMatchObject({ criterion: '对应输入' });
      expect(scoped.steps[1].acceptanceItems[0]).not.toHaveProperty('scenario');

      await expect(execute({ operation: 'review', handoffId: root.id, stepId: step.id, decision: 'accept', note: 'hash错误',
        attempt: assignment.attempt, resultDigest: '0'.repeat(64), checks }))
        .rejects.toThrow('goal-workflow-review-result-binding-required');
      await expect(execute({ operation: 'review', handoffId: root.id, stepId: step.id, decision: 'accept', note: '旧attempt',
        attempt: assignment.attempt - 1, checks }))
        .rejects.toThrow('goal-workflow-review-result-binding-required');
      await expect(execute({ operation: 'review', handoffId: root.id, stepId: step.id, targetHandoffId: reviewHandoff.id,
        decision: 'accept', note: '额外字段', checks }))
        .rejects.toThrow('invalid-goal-workflow-update');
      await expect(execute({ operation: 'review', handoffId: root.id, stepId: step.id, decision: 'accept', note: '文件缺失不可接受', checks }))
        .rejects.toThrow('goal-workflow-required-files-not-verified');
      expect(workflow.get(root.id).steps[0].status).toBe('submitted');

      fileDeliveryStatus = 'present';
      const accepted = JSON.parse((await execute({ operation: 'review', handoffId: root.id, stepId: step.id,
        decision: 'accept', note: '按当前绑定独立核实通过', checks })).result);
      expect(accepted.steps[0]).toMatchObject({ status: 'accepted', review: {
        attempt: assignment.attempt, resultDigest: assignment.resultDigest,
        checks: expect.arrayContaining([expect.objectContaining({ itemId: checks[0].itemId, status: 'passed' })]),
      } });
    } finally { remove(); }
  });
});
