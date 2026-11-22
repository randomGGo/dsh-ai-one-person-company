import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createAssignedTaskControlService } from '../src/host/assigned-task-control.mjs';
import { createAssignedTaskTools } from '../src/host/assigned-task-tools.mjs';

const directories = [];
const stores = [];
const CONTROLS_TOOL = 'workbench_control_assigned_goal_task';

function openStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-assigned-task-control-'));
  directories.push(dir);
  const store = new WorkbenchStore(dir);
  stores.push(store);
  return store;
}

function nativeGrant(store, handoffId) {
  const preview = store.previewNativeTextAuthorization({ handoffId, provider: 'synthetic-provider', model: 'synthetic-model' });
  return store.issueNativeTextAuthorization({ handoffId, authorizationId: randomUUID(), provider: 'synthetic-provider',
    model: 'synthetic-model', modelSelection: preview.modelSelection,
    expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }), snapshotDigest: preview.snapshotDigest,
    instructionsDigest: preview.instructionsDigest, expiresAt: Date.now() + 120_000,
    maxModelRequests: 2, allowArchiveExcerpts: false });
}

async function setup({ isOwner = () => true, queueOverride = null, recordResult = null, projectName = '合成项目' } = {}) {
  const store = openStore();
  store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL)');
  const savedCard = store.saveCard({ title: '合成任务卡', projectName, description: '临时元数据' });
  const agent = await store.createAgent({ name: '合成执行Agent', description: '只用于隔离测试', projectName });
  const card = store.saveCard({ ...savedCard, responsibleAgentId: agent.id });
  const parent = store.createHandoff({ requestId: randomUUID(), goal: '按步骤完成合成任务', cardId: card.id, agentId: agent.id });
  const goalWorkflow = createGoalWorkflowService(store);
  goalWorkflow.update({ handoffId: parent.id, action: 'plan',
    steps: [{ title: '唯一子步骤', acceptance: '存在真实完成结果' }] });
  const step = goalWorkflow.get(parent.id).steps[0];
  const childWorkflow = goalWorkflow.update({ handoffId: parent.id, action: 'dispatch', stepId: step.id });
  const childId = childWorkflow.steps[0].childHandoffId;
  const parentNative = nativeGrant(store, parent.id);
  const childNative = nativeGrant(store, childId);
  store.chooseNewSessionForHandoff(childId);
  const context = { employeeId: agent.id, sessionId: 'synthetic-parent-session', requestId: 'synthetic-parent-request',
    parentSessionId: 'synthetic-parent-session', parentRequestId: 'synthetic-parent-request' };
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,
    execution_request_id=?,execution_started_at=? WHERE id=?`)
    .run(context.sessionId, context.requestId, new Date().toISOString(), parent.id);

  let queueCalls = 0;
  const queued = [];
  const service = createAssignedTaskControlService({ store, goalWorkflow, isOwnerAction: isOwner,
    queueSelectedHandoff: queueOverride ?? ((input) => {
      queueCalls += 1;
      return store.transaction(() => {
        const receipt = input.consumeForQueue();
        queued.push(receipt);
        return { handoffId: input.handoffId, status: 'queued' };
      });
    }), recordGoalWorkflowResult: recordResult ?? ((evidence) => { queued.push({ captured: evidence }); }) });
  return { store, agent, card, parent, childId, step, goalWorkflow, parentNative, childNative,
    service, context, queued, get queueCalls() { return queueCalls; } };
}

function issueControl(fixture, expiresAt = Date.now() + 60_000) {
  const input = { parentHandoffId: fixture.parent.id, childHandoffId: fixture.childId, expiresAt };
  const preview = fixture.service.preview(input);
  return fixture.service.issue({ ...input, expectedPreviewDigest: preview.previewDigest });
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('assigned GoalWorkflow task control', () => {
  it('requires an Owner-issued exact scope and consumes it once inside the injected queue transaction', async () => {
    const fixture = await setup();
    const denied = createAssignedTaskControlService({ store: fixture.store, goalWorkflow: fixture.goalWorkflow,
      isOwnerAction: () => false, queueSelectedHandoff: async () => ({}), recordGoalWorkflowResult: () => {} });
    expect(() => denied.preview({ parentHandoffId: fixture.parent.id, childHandoffId: fixture.childId,
      expiresAt: Date.now() + 60_000 })).toThrow('assigned-task-control-owner-required');

    const issued = issueControl(fixture);
    expect(issued).toMatchObject({ status: 'authorized', maxStarts: 1, childHandoffId: fixture.childId });
    const listed = fixture.service.listForAgent({ parentHandoffId: fixture.parent.id, employeeId: fixture.agent.id });
    expect(listed).toEqual([expect.objectContaining({ controlId: issued.controlId, childHandoffId: fixture.childId, choice: 'new' })]);

    const attempts = await Promise.allSettled([
      fixture.service.startForAgent({ controlId: issued.controlId, parentHandoffId: fixture.parent.id,
        employeeId: fixture.agent.id, ...fixture.context }),
      fixture.service.startForAgent({ controlId: issued.controlId, parentHandoffId: fixture.parent.id,
        employeeId: fixture.agent.id, ...fixture.context }),
    ]);
    const first = attempts.find((item) => item.status === 'fulfilled')?.value;
    expect(attempts.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter((item) => item.status === 'rejected')).toHaveLength(1);
    expect(first).toMatchObject({ status: 'queued', queued: true, handoffId: fixture.childId });
    expect(fixture.queued).toHaveLength(1);
    expect(fixture.queued[0]).toMatchObject({ controlId: issued.controlId, handoffId: fixture.childId,
      childNativeAuthorizationId: fixture.childNative.authorizationId });
    expect(fixture.queued).toHaveLength(1);
  });

  it('denies wrong actors and parent revocation before queue consumption', async () => {
    const fixture = await setup();
    const issued = issueControl(fixture);
    await expect(fixture.service.startForAgent({ controlId: issued.controlId, parentHandoffId: fixture.parent.id,
      ...fixture.context, employeeId: 'other-agent' })).rejects.toThrow('assigned-task-control-scope-stale');
    expect(fixture.queued).toHaveLength(0);

    const unselected = await setup({ projectName: null });
    unselected.store.db.prepare('DELETE FROM workbench_managed_session_execution_choices WHERE handoff_id=?').run(unselected.childId);
    unselected.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='pending',execution_session_id=NULL,
      execution_request_id=NULL,execution_started_at=NULL WHERE id=?`).run(unselected.parent.id);
    const unselectedControl = issueControl(unselected);
    expect(unselected.service.readControl(unselectedControl.controlId).scope.selectionPolicy)
      .toBe('target-current-owner-authorized-choice');
    const approvedScope = unselected.store.db.prepare(`SELECT scope_json,scope_digest
      FROM workbench_assigned_task_controls WHERE control_id=?`).get(unselectedControl.controlId);
    await expect(unselected.service.startForAgent({ controlId: unselectedControl.controlId,
      parentHandoffId: unselected.parent.id, employeeId: unselected.agent.id, ...unselected.context }))
      .rejects.toThrow('assigned-task-parent-not-live');
    unselected.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,
      execution_request_id=?,execution_started_at=? WHERE id=?`)
      .run(unselected.context.sessionId, unselected.context.requestId, new Date().toISOString(), unselected.parent.id);
    await expect(unselected.service.startForAgent({ controlId: unselectedControl.controlId,
      parentHandoffId: unselected.parent.id, employeeId: unselected.agent.id, ...unselected.context }))
      .rejects.toThrow('assigned-task-session-choice-required');
    expect(unselected.queued).toHaveLength(0);
    unselected.store.chooseNewSessionForHandoff(unselected.childId);
    const unselectedStarted = await unselected.service.startForAgent({ controlId: unselectedControl.controlId,
      parentHandoffId: unselected.parent.id, employeeId: unselected.agent.id, ...unselected.context });
    expect(unselectedStarted).toMatchObject({ status: 'queued', handoffId: unselected.childId });
    const consumed = unselected.service.readControl(unselectedControl.controlId);
    expect(unselected.store.db.prepare(`SELECT scope_json,scope_digest
      FROM workbench_assigned_task_controls WHERE control_id=?`).get(unselectedControl.controlId)).toEqual(approvedScope);
    expect(consumed.consumedChoice).toMatchObject({ mode: 'new' });
    expect(consumed.consumedChoiceDigest).toBe(unselected.queued[0].choiceDigest);
    expect(unselected.queued).toHaveLength(1);

    const childGrantRevoked = await setup();
    const childGrantControl = issueControl(childGrantRevoked);
    childGrantRevoked.store.db.prepare('UPDATE workbench_native_text_authorizations SET revoked_at=? WHERE authorization_id=?')
      .run(new Date().toISOString(), childGrantRevoked.childNative.authorizationId);
    await expect(childGrantRevoked.service.startForAgent({ controlId: childGrantControl.controlId,
      parentHandoffId: childGrantRevoked.parent.id, ...childGrantRevoked.context }))
      .rejects.toThrow('assigned-task-native-authorization-invalid');
    expect(childGrantRevoked.queued).toHaveLength(0);

    const race = await setup();
    const raceControl = issueControl(race);
    const revokeBeforeQueue = async (input) => {
      race.store.db.prepare('UPDATE workbench_native_text_authorizations SET revoked_at=? WHERE authorization_id=?')
        .run(new Date().toISOString(), race.parentNative.authorizationId);
      return race.store.transaction(() => input.consumeForQueue());
    };
    const protectedService = createAssignedTaskControlService({ store: race.store, goalWorkflow: race.goalWorkflow,
      isOwnerAction: () => true, queueSelectedHandoff: revokeBeforeQueue, recordGoalWorkflowResult: () => {} });
    await expect(protectedService.startForAgent({ controlId: raceControl.controlId, parentHandoffId: race.parent.id,
      employeeId: race.agent.id, ...race.context })).rejects.toThrow('assigned-task-native-authorization-invalid');
    expect(protectedService.readControl(raceControl.controlId).status).toBe('authorized');
    expect(race.store.db.prepare('SELECT count(*) AS n FROM workbench_execution_queue WHERE handoff_id=?').get(race.childId).n).toBe(0);
  });

  it('lets the Owner revoke an expired unused control and issue a fresh one for the same child', async () => {
    const fixture = await setup();
    const expired = issueControl(fixture, Date.now() + 60_000);
    fixture.store.db.prepare('UPDATE workbench_assigned_task_controls SET expires_at=? WHERE control_id=?')
      .run(Date.now() - 1, expired.controlId);
    expect(fixture.service.readControl(expired.controlId)).toMatchObject({ status: 'authorized', expiresAt: expect.any(Number) });
    expect(fixture.service.revoke({ controlId: expired.controlId })).toEqual({ revoked: true });
    expect(fixture.service.readControl(expired.controlId).status).toBe('revoked');

    const renewed = issueControl(fixture, Date.now() + 60_000);
    expect(renewed).toMatchObject({ status: 'authorized', childHandoffId: fixture.childId });
    expect(fixture.service.readControl(renewed.controlId)).toMatchObject({ status: 'authorized', childHandoffId: fixture.childId });
    expect(fixture.store.db.prepare(`SELECT status FROM workbench_assigned_task_controls WHERE control_id=?`)
      .get(expired.controlId).status).toBe('revoked');
  });

  it('clips a requested control expiry to both Native grants and issues only the previewed cutoff', async () => {
    const fixture = await setup();
    const requestedExpiry = Date.now() + 10 * 60_000;
    const input = { parentHandoffId: fixture.parent.id, childHandoffId: fixture.childId, expiresAt: requestedExpiry };
    const preview = fixture.service.preview(input);
    const expectedExpiry = Math.min(fixture.parentNative.expiresAt, fixture.childNative.expiresAt);
    expect(preview.expiresAt).toBe(expectedExpiry);
    expect(preview.expiresAt).toBeLessThan(requestedExpiry);
    const issued = fixture.service.issue({ ...input, expiresAt: preview.expiresAt, expectedPreviewDigest: preview.previewDigest });
    expect(issued).toMatchObject({ status: 'authorized', expiresAt: expectedExpiry });
    expect(fixture.service.readControl(issued.controlId)).toMatchObject({ expiresAt: expectedExpiry, status: 'authorized' });
  });

  it('keeps unknown children terminal and captures only the matching completed Store result', async () => {
    const captured = [];
    const fixture = await setup({ recordResult: (evidence) => { captured.push(evidence); } });
    const issued = issueControl(fixture);
    await fixture.service.startForAgent({ controlId: issued.controlId, parentHandoffId: fixture.parent.id,
      employeeId: fixture.agent.id, ...fixture.context });

    fixture.store.db.prepare("UPDATE workbench_handoffs SET execution_status='interrupted' WHERE id=?").run(fixture.childId);
    expect(await fixture.service.captureCompletedHandoff(fixture.childId)).toMatchObject({ status: 'outcome_unknown', captured: false });
    await expect(fixture.service.startForAgent({ controlId: issued.controlId, parentHandoffId: fixture.parent.id,
      employeeId: fixture.agent.id, ...fixture.context })).rejects.toThrow('assigned-task-control-not-startable');
    expect(captured).toHaveLength(0);

    const cancelled = await setup({ recordResult: (evidence) => { captured.push(evidence); } });
    const cancelledControl = issueControl(cancelled);
    await cancelled.service.startForAgent({ controlId: cancelledControl.controlId, parentHandoffId: cancelled.parent.id,
      employeeId: cancelled.agent.id, ...cancelled.context });
    cancelled.store.db.prepare("INSERT INTO workbench_execution_queue(handoff_id,state,requested_at) VALUES(?,'cancelled',?)")
      .run(cancelled.childId, new Date().toISOString());
    expect(await cancelled.service.captureCompletedHandoff(cancelled.childId)).toMatchObject({ status: 'cancelled', captured: false });
    await expect(cancelled.service.startForAgent({ controlId: cancelledControl.controlId, parentHandoffId: cancelled.parent.id,
      employeeId: cancelled.agent.id, ...cancelled.context })).rejects.toThrow('assigned-task-control-not-startable');
    expect(captured).toHaveLength(0);
  });

  it('only installs a Native tool for the live parent and returns an actual completed result', async () => {
    const captured = [];
    const fixture = await setup({ recordResult: (evidence) => { captured.push(evidence); } });
    const issued = issueControl(fixture);
    const toolMap = new Map();
    const tools = { modeFor: () => 'native', register: (definition) => {
      toolMap.set(definition.name, definition);
      return () => toolMap.delete(definition.name);
    }, get: (name) => toolMap.get(name) };
    const agent = { id: fixture.agent.id, session: { id: fixture.context.sessionId }, ctx: { tools } };
    const registry = new Map([[fixture.context.sessionId, agent]]);
    const toolset = createAssignedTaskTools({ store: fixture.store, assignedTaskControl: fixture.service,
      agentRegistry: { get: (id) => registry.get(id) }, defineTool: (definition) => definition,
      resolveAgentContext: ({ handoff }) => ({ taskId: handoff.id, handoffId: handoff.id, actorId: handoff.agentId,
        sessionId: fixture.context.sessionId, requestId: fixture.context.requestId, role: 'executor' }),
      authorizeToolOperation: async () => true });
    const dispose = toolset.install(agent, fixture.parent.id, fixture.context.requestId);
    const definition = toolMap.get(CONTROLS_TOOL);
    expect(definition).toBeTruthy();
    const exec = { agent, name: CONTROLS_TOOL };
    const listed = await definition.execute({ operation: 'list' }, exec);
    expect(JSON.parse(listed.result)).toEqual([expect.objectContaining({ controlId: issued.controlId, childHandoffId: fixture.childId })]);
    await definition.execute({ operation: 'start', controlId: issued.controlId }, exec);

    fixture.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_session_id='synthetic-child-session',
      execution_request_id='synthetic-child-request',execution_result_json=? WHERE id=?`)
      .run(JSON.stringify({ version: 1, summary: '合成完成结果', metrics: [] }), fixture.childId);
    const capturedByTool = await definition.execute({ operation: 'read-result', controlId: issued.controlId }, exec);
    const result = JSON.parse(capturedByTool.result);
    expect(result).toMatchObject({ captured: true, status: 'completed', handoffId: fixture.childId,
      consumedChoice: { mode: 'new' },
      result: { version: 1, summary: '合成完成结果', metrics: [] } });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ parentHandoffId: fixture.parent.id, childHandoffId: fixture.childId,
      stepId: fixture.step.id, attempt: 1, childRequestId: 'synthetic-child-request',
      submittedBy: { source: 'assigned-task-control', controlId: issued.controlId } });
    dispose();
    expect(toolset.allows(exec)).toBe(false);

    const drifted = await setup({ recordResult: (evidence) => { captured.push(evidence); } });
    const driftedControl = issueControl(drifted);
    await drifted.service.startForAgent({ controlId: driftedControl.controlId, parentHandoffId: drifted.parent.id,
      employeeId: drifted.agent.id, ...drifted.context });
    const savedSnapshot = drifted.store.getHandoff(drifted.childId).snapshot;
    drifted.store.db.prepare(`UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?`)
      .run(JSON.stringify({ ...savedSnapshot, syntheticTamper: true }), drifted.childId);
    drifted.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_session_id='drifted-session',
      execution_request_id='drifted-request',execution_result_json=? WHERE id=?`)
      .run(JSON.stringify({ version: 1, summary: '不得收回的结果', metrics: [] }), drifted.childId);
    await expect(drifted.service.captureCompletedHandoff(drifted.childId)).rejects.toThrow('assigned-task-result-snapshot-stale');
    expect(captured).toHaveLength(1);
  });
});
