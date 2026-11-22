import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';

const stores = [];
const directories = [];
function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-native-text-store-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  createArchiveWorkspace({ store, stateDir, discoveryRoots: [] });
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function prepareAuthorizedNativeExecution(store, { maxModelRequests = 1, instructions = '只处理此卡片任务。', model = 'synthetic-model' } = {}) {
  const card = store.saveCard({ title: '合成Native任务', projectName: '合成项目', description: '只核对给定数字' });
  const agent = await store.createAgent({ name: '合成执行员工', projectName: '合成项目', instructions });
  store.saveCard({ ...card, responsibleAgentId: agent.id });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: '合成计算', cardId: card.id, agentId: agent.id });
  const provider = 'synthetic-provider';
  const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider, model });
  const modelSelection = { source: 'dsh-default', selection: null };
  const grant = store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
    expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }), snapshotDigest: preview.snapshotDigest,
    instructionsDigest: preview.instructionsDigest, modelSelection, provider, model, expiresAt: Date.now() + 60_000,
    maxModelRequests, allowArchiveExcerpts: false });
  store.queueHandoffExecution(handoff.id);
  const requestId = randomUUID();
  const sessionId = randomUUID();
  const claimed = store.claimNextQueuedExecution(requestId, sessionId, handoff.id);
  expect(claimed?.execution.status, JSON.stringify(store.getHandoff(handoff.id)?.execution)).toBe('starting');
  store.setHandoffExecutionModelSelection(handoff.id, requestId, sessionId, modelSelection);
  store.recordAgentSession({ employeeId: agent.id, taskId: handoff.id, handoffId: handoff.id, sessionId,
    stage: 'active', scopeDigest: createHash('sha256').update(`${handoff.id}:${requestId}`).digest('hex'), modelSelection });
  store.markHandoffPromptIntent(handoff.id, requestId, sessionId, grant.authorizationId);
  return { handoff, agent, provider, model, requestId, sessionId, grant };
}

describe('Native text model authorization', () => {
  it('labels a continuation denial as budget exhaustion only when every non-budget binding remains valid', async () => {
    const store = openStore();
    const run = await prepareAuthorizedNativeExecution(store);
    store.db.exec('CREATE TABLE workbench_goal_workflow_continuation_tasks (handoff_id TEXT PRIMARY KEY)');
    store.db.prepare('INSERT INTO workbench_goal_workflow_continuation_tasks (handoff_id) VALUES (?)').run(run.handoff.id);
    const check = vi.spyOn(store, 'isGoalWorkflowContinuationTaskValid')
      .mockImplementation((_task, _handoff, _grant, options) => options?.allowBudgetExhausted === true);
    const input = { handoffId: run.handoff.id, sessionId: run.sessionId, requestId: run.requestId, provider: run.provider, model: run.model };
    expect(store.authorizeNativeModelRoute(input)).toMatchObject({ authorized: false, reason: 'model-request-budget-exhausted' });
    expect(store.getNativeTextAuthorization(run.handoff.id).modelRequests).toBe(0);
    check.mockReturnValue(false);
    expect(store.authorizeNativeModelRoute(input)).toEqual({ authorized: false, covered: true });
    expect(store.authorizeNativeModelRoute({ ...input, model: 'different-model' })).toEqual({ authorized: false, covered: true });
    check.mockRestore();
  });

  it('binds queue, session, current route and request attempts, then fails closed after interruption', async () => {
    const store = openStore();
    const run = await prepareAuthorizedNativeExecution(store, { maxModelRequests: 1 });
    expect(store.getNativeModelRequestBinding(run.sessionId)).toMatchObject({ handoffId: run.handoff.id, requestId: run.requestId });
    expect(store.authorizeNativeModelRoute({ handoffId: run.handoff.id, sessionId: run.sessionId,
      requestId: run.requestId, provider: run.provider, model: run.model })).toMatchObject({ authorized: true, covered: true });
    expect(store.authorizeNativeModelRequest({ sessionId: run.sessionId, requestId: run.requestId,
      provider: run.provider, model: run.model })).toMatchObject({ authorized: true, modelRequest: 1, maxModelRequests: 1 });
    expect(store.authorizeNativeModelRequest({ sessionId: run.sessionId, requestId: run.requestId,
      provider: run.provider, model: run.model })).toMatchObject({ authorized: false });
    expect(store.authorizeNativeModelRoute({ handoffId: run.handoff.id, sessionId: run.sessionId,
      requestId: run.requestId, provider: 'changed-provider', model: run.model })).toMatchObject({ authorized: false, covered: true });

    store.failHandoffExecution(run.handoff.id, 'synthetic interruption', 'interrupted');
    expect(store.getNativeModelRequestBinding(run.sessionId)).toBeNull();
    expect(store.authorizeNativeModelRequest({ sessionId: run.sessionId, requestId: run.requestId,
      provider: run.provider, model: run.model })).toMatchObject({ authorized: false, covered: true });
  });

  it('does not accept a model dispatch before the exact prompt intent', async () => {
    const store = openStore();
    const run = await prepareAuthorizedNativeExecution(store);
    store.db.prepare(`UPDATE workbench_handoffs SET execution_prompt_intent_at=NULL,
      execution_prompt_intent_authorization_id=NULL,execution_prompt_intent_session_id=NULL,execution_prompt_intent_request_id=NULL WHERE id=?`).run(run.handoff.id);
    expect(store.authorizeNativeModelRequest({ sessionId: run.sessionId, requestId: run.requestId,
      provider: run.provider, model: run.model })).toMatchObject({ authorized: false });
  });

  it('denies dispatch after a blank-instruction employee is disabled', async () => {
    const store = openStore();
    const run = await prepareAuthorizedNativeExecution(store, { instructions: '' });
    store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(run.agent.id);
    expect(store.getEnabledAgentProfile(run.agent.id)).toBeNull();
    expect(store.authorizeNativeModelRoute({ handoffId: run.handoff.id, sessionId: run.sessionId,
      requestId: run.requestId, provider: run.provider, model: run.model })).toMatchObject({ authorized: false, covered: true });
    expect(store.authorizeNativeModelRequest({ sessionId: run.sessionId, requestId: run.requestId,
      provider: run.provider, model: run.model })).toMatchObject({ authorized: false });
    expect(store.getNativeTextAuthorization(run.handoff.id).modelRequests).toBe(0);
  });

  it('accepts a valid model identifier within the existing 240-character limit', async () => {
    const store = openStore();
    const longModel = `synthetic-${'m'.repeat(180)}`;
    const run = await prepareAuthorizedNativeExecution(store, { model: longModel });
    expect(run.model).toHaveLength(190);
    expect(store.authorizeNativeModelRoute({ handoffId: run.handoff.id, sessionId: run.sessionId,
      requestId: run.requestId, provider: run.provider, model: run.model })).toMatchObject({ authorized: true, covered: true });
    expect(store.authorizeNativeModelRequest({ sessionId: run.sessionId, requestId: run.requestId,
      provider: run.provider, model: run.model })).toMatchObject({ authorized: true, modelRequest: 1 });
  });

  it('keeps cancellation terminal for a pending native task', async () => {
    const store = openStore();
    const card = store.saveCard({ title: '可重排合成任务', projectName: '合成项目', description: '只核对给定数字' });
    const agent = await store.createAgent({ name: '可重排合成员工', projectName: '合成项目', instructions: '只处理此卡片任务。' });
    store.saveCard({ ...card, responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '合成重排', cardId: card.id, agentId: agent.id });
    const provider = 'synthetic-provider';
    const model = 'synthetic-model';
    const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider, model });
    const modelSelection = { source: 'dsh-default', selection: null };
    const grant = store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
      expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }), snapshotDigest: preview.snapshotDigest,
      instructionsDigest: preview.instructionsDigest, modelSelection, provider, model, expiresAt: Date.now() + 60_000,
      maxModelRequests: 2, allowArchiveExcerpts: false });
    const queued = store.queueHandoffExecution(handoff.id);
    expect(store.cancelQueuedHandoff(handoff.id).execution.status).toBe('cancelled');
    expect(store.queueHandoffExecution(handoff.id).execution).toMatchObject({ status: 'cancelled', queue: { state: 'cancelled' } });
    expect(store.getNativeTextAuthorization(handoff.id).authorizationId).toBe(grant.authorizationId);
    expect(store.claimNextQueuedExecution(randomUUID(), randomUUID(), handoff.id)).toBeNull();
  });
});
