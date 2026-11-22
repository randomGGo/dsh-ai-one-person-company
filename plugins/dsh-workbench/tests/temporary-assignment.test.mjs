import { afterEach, describe, expect, it } from 'vitest';
import React from 'react';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';

import { HandoffComposer } from '../src/client/HandoffComposer.jsx';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffScheduler } from '../src/host/scheduler.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { handoffInput } from '../src/client/schemas.mjs';

const stores = [];
const stateDirs = [];
const fixedScopeProofExpiresAt = Date.now() + 60_000;

function openStoreWithOptions(options) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-temporary-assignment-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, options);
  stores.push(store);
  return { store, stateDir };
}

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-temporary-assignment-'));
  stateDirs.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return { store, stateDir };
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const stateDir of stateDirs.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

async function makeProject(store, { projectName = '项目甲', assigned = true } = {}) {
  const card = store.saveCard({ title: '合成卡片', projectName, responsibleAgentId: null, description: '合成说明' });
  store.saveCard({ title: '其他项目合成卡片', projectName: '项目乙', responsibleAgentId: null, description: '合成说明' });
  const responsible = await store.createAgent({ name: '原负责人', description: '原职责', projectName });
  const temporary = await store.createAgent({ name: '临时执行者', description: '临时职责', projectName });
  const sameProjectAlt = await store.createAgent({ name: '另一候选', description: '另一职责', projectName });
  const globalAgent = await store.createAgent({ name: '全局 Agent', description: '全局职责', projectName: null });
  const otherProjectAgent = await store.createAgent({ name: '其他项目 Agent', description: '其他职责', projectName: '项目乙' });
  return {
    card: assigned ? store.saveCard({ ...card, responsibleAgentId: responsible.id }) : card,
    responsible, temporary, sameProjectAlt, globalAgent, otherProjectAgent,
  };
}

const requestId = '5e84231e-e923-41ad-9bde-516287d9c7a9';

describe('temporary task assignment', () => {
  it('persists an explicit same-project assignment without changing the card lead or ordinary snapshot contract', async () => {
    const { store, stateDir } = openStore();
    const { card, responsible, temporary, sameProjectAlt } = await makeProject(store);
    const input = { requestId, goal: '整理本次项目数据', cardId: card.id, agentId: temporary.id, temporaryReason: '协助整理本次活动记录' };
    const handoff = store.createHandoff(input);

    expect(handoff.agentId).toBe(temporary.id);
    expect(handoff.snapshot.agent).toMatchObject({ id: temporary.id, name: '临时执行者', description: '临时职责', projectName: '项目甲' });
    expect(handoff.snapshot.temporaryAssignment).toEqual({ reason: '协助整理本次活动记录', scope: 'this_handoff_only' });
    expect(handoff.snapshot.card.responsibleAgentId).toBe(responsible.id);
    expect(store.getCard(card.id).responsibleAgentId).toBe(responsible.id);
    expect(store.createHandoff(input)).toEqual(handoff);
    expect(() => store.createHandoff({ ...input, temporaryReason: '改了理由' })).toThrow('request-id-conflict');
    expect(() => store.createHandoff({ ...input, agentId: sameProjectAlt.id, temporaryReason: '改了执行者' })).toThrow('request-id-conflict');
    expect(handoffInput().parse({ ...input })).toEqual(input);
    expect(() => handoffInput().parse({ ...input, temporaryReason: '' })).toThrow();
    expect(() => handoffInput().parse({ ...input, extra: true })).toThrow();

    store.updateAgent({ id: temporary.id, name: '之后改名', description: '之后修改的职责' });
    const ordinary = store.createHandoff({ requestId: '5e84231e-e923-41ad-9bde-516287d9c7aa', goal: '照旧执行', cardId: card.id, agentId: responsible.id });
    expect(ordinary.snapshot.temporaryAssignment).toBeUndefined();
    expect(ordinary.snapshot.agent.id).toBe(responsible.id);
    const legacyWithoutCardLead = await makeProject(store, { projectName: '项目丙', assigned: false });
    const legacy = store.createHandoff({ requestId: '5e84231e-e923-41ad-9bde-516287d9c7ab', goal: '兼容旧 Host 调用', cardId: legacyWithoutCardLead.card.id, agentId: legacyWithoutCardLead.responsible.id });
    expect(legacy.snapshot.temporaryAssignment).toBeUndefined();

    store.close();
    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    const durable = reopened.getHandoff(handoff.id);
    expect(durable.snapshot.temporaryAssignment).toEqual({ reason: '协助整理本次活动记录', scope: 'this_handoff_only' });
    expect(durable.snapshot.agent).toMatchObject({ id: temporary.id, name: '临时执行者', description: '临时职责' });
    expect(durable.snapshot.card.responsibleAgentId).toBe(responsible.id);
    expect(reopened.getCard(card.id).responsibleAgentId).toBe(responsible.id);
  });

  it('rejects global, cross-project, unassigned-project and same-lead temporary candidates', async () => {
    const { store } = openStore();
    const { card, responsible, globalAgent, otherProjectAgent } = await makeProject(store);
    const attempt = (agentId, temporaryReason = '本次协作') => store.createHandoff({
      requestId: randomUUID(), goal: '临时测试', cardId: card.id, agentId, temporaryReason,
    });
    expect(() => attempt(responsible.id)).toThrow('temporary-agent-must-differ');
    expect(() => attempt(globalAgent.id)).toThrow('temporary-agent-must-belong-to-project');
    expect(() => attempt(otherProjectAgent.id)).toThrow('agent-project-mismatch');

    const unassigned = await makeProject(store, { projectName: null, assigned: false });
    expect(() => store.createHandoff({ requestId: randomUUID(), goal: '无项目临时任务', cardId: unassigned.card.id, agentId: unassigned.temporary.id, temporaryReason: '不允许' })).toThrow('temporary-agent-project-required');
    const missingReason = { requestId: randomUUID(), goal: '不能隐式临时', cardId: card.id, agentId: globalAgent.id };
    expect(store.createHandoff(missingReason).snapshot.temporaryAssignment).toBeUndefined();
  });

  it('blocks explicit temporary execution and prevents queued legacy rows from blocking ordinary FIFO work', async () => {
    const { store } = openStore();
    const { card, responsible, temporary } = await makeProject(store);
    const assigned = store.createHandoff({ requestId: '6e84231e-e923-41ad-9bde-516287d9c7a9', goal: '临时任务', cardId: card.id, agentId: temporary.id, temporaryReason: '合成队列测试' });
    expect(() => store.queueHandoffExecution(assigned.id)).toThrow('temporary-assignment-isolation-required');
    expect(() => store.claimHandoffExecution(assigned.id, 'direct-claim')).toThrow('temporary-assignment-isolation-required');

    const ordinary = store.createHandoff({ requestId: '6e84231e-e923-41ad-9bde-516287d9c7aa', goal: '普通任务', cardId: card.id, agentId: responsible.id });
    store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'queued',?)").run(assigned.id, new Date().toISOString());
    store.queueHandoffExecution(ordinary.id);
    const reservedId = store.nextQueuedHandoffId();
    expect(reservedId).toBe(ordinary.id);
    expect(store.claimNextQueuedExecution('expected-request', 'expected-session', 'another-handoff')).toBeNull();
    const claimed = [];
    const scheduler = new HandoffScheduler({
      store,
      runClaimed: async (handoff) => {
        claimed.push(handoff.id);
        store.failHandoffExecution(handoff.id, '合成执行完成', 'failed');
      },
    });
    await scheduler.start(ordinary.id);
    expect(claimed).toEqual([ordinary.id]);
    expect(store.getHandoff(assigned.id).execution.queue).toMatchObject({ state: 'queued_paused', pauseReason: '临时指派需等待 B03 权限隔离验证；此任务未启动' });
    expect(store.getHandoff(ordinary.id).execution.status).toBe('failed');
  });

  it('reports a legacy queued assignment during update maintenance without pausing it', async () => {
    const { store, stateDir } = openStore();
    const { card, temporary } = await makeProject(store);
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: '合成旧队列任务',
      cardId: card.id, agentId: temporary.id, temporaryReason: '合成维护检查' });
    store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'queued',?)")
      .run(handoff.id, new Date().toISOString());
    const executor = new HandoffExecutor({ store, sessionController: {}, cwd: stateDir });
    try {
      const activity = executor.getUpdateMaintenanceActivity();
      expect(store.getHandoff(handoff.id).execution.queue).toMatchObject({ state: 'queued', pauseReason: null });
      expect(activity.hasQueuedHandoffs).toBe(true);
    } finally {
      await executor.dispose();
    }
  });

  it('runs a trusted temporary assignment through one digest-bound scope and never falls back to the ordinary controller', async () => {
    let permissionId;
    const phases = [];
    const adapter = {
      selectPermissionRequestId: (context) => { if (context.assignment) expect(context.assignment.agentId).toBe(context.assignment.agentId); return permissionId; },
      proveExecutionScope: (evidence) => {
        phases.push(structuredClone(evidence));
        return { authorizationVerified: true, authorizationRef: 'temp-auth-v1', isolationApplied: true, phase: evidence.phase, handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId, permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature, ...(evidence.assignmentDigest ? { assignmentDigest: evidence.assignmentDigest } : {}), expiresAt: fixedScopeProofExpiresAt, runnerId: 'temp-scoped-runner-v1' };
      },
    };
    const { store } = openStoreWithOptions({ executionScopeProofAdapter: adapter });
    const { card, temporary } = await makeProject(store);
    const handoff = store.createHandoff({ requestId: '8e84231e-e923-41ad-9bde-516287d9c7a9', goal: '整理本次项目数据', cardId: card.id, agentId: temporary.id, temporaryReason: '临时协助整理活动记录' });
    const permission = store.createExecutionPermissionRequest({ handoffId: handoff.id, tools: ['project_files'], directories: ['reports'], domains: [], sideEffects: ['write_project_files'], terminalCommands: [] });
    permissionId = permission.id;
    const calls = { scopedCreate: 0, scopedPrompt: 0, ordinaryCreate: 0, ordinaryPrompt: 0 };
    const received = [];
    const executor = new HandoffExecutor({ store, cwd: 'C:\\synthetic\\sessions', sessionController: { async create() { calls.ordinaryCreate++; return {}; }, async prompt() { calls.ordinaryPrompt++; return { accepted: true }; }, async *follow() {} }, scopedRunner: { runnerId: 'temp-scoped-runner-v1', async *follow() {}, async page() { return { records: [], hasMore: false }; }, async create(input) { calls.scopedCreate++; received.push(input.scopeProof); return { sessionId: input.sessionId }; }, async prompt(input) { calls.scopedPrompt++; received.push(input.scopeProof); expect(input.content[0].text).toContain('临时职责原因：临时协助整理活动记录'); expect(input.content[0].text).toContain('仅限当前 handoff'); return { accepted: true }; } } });
    await executor.start(handoff.id);
    expect(phases.map((item) => item.phase)).toEqual(['queue', 'claim', 'create', 'prompt']);
    expect(phases.every((item) => item.assignmentDigest === received[0].assignmentDigest && JSON.stringify(item.assignment) === JSON.stringify(received[0].assignment))).toBe(true);
    expect(received[0].assignment).toMatchObject({ handoffId: handoff.id, goal: handoff.goal, cardId: card.id, projectName: '项目甲', agentId: temporary.id, reason: '临时协助整理活动记录', duty: '临时职责', scope: 'this_handoff_only' });
    expect(received[1].assignmentDigest).toBe(received[0].assignmentDigest);
    const expectedQueueBinding = createHash('sha256').update(JSON.stringify([permission.id, received[0].scopeSignature, 'temp-auth-v1', received[0].expiresAt, received[0].runnerId, received[0].assignmentDigest]), 'utf8').digest('hex');
    expect(store.db.prepare('SELECT scope_binding_sha256 FROM workbench_execution_queue WHERE handoff_id=?').get(handoff.id).scope_binding_sha256).toBe(expectedQueueBinding);
    expect(store.getHandoff(handoff.id).execution.queue.state).toBe('claimed');
    expect(calls).toEqual({ scopedCreate: 1, scopedPrompt: 1, ordinaryCreate: 0, ordinaryPrompt: 0 });
    await executor.dispose();
  });

  it('rejects stale temporary agent, project, permission, and authorization bindings before scoped create', async () => {
    for (const mismatch of ['agent-disabled', 'agent-project', 'card-project', 'permission-scope', 'authorization', 'claim-to-create']) {
      let selectedId;
      let authorizationRef = 'temp-auth-v1';
      const phases = [];
      const adapter = {
        selectPermissionRequestId: () => selectedId,
        proveExecutionScope: (evidence) => {
          phases.push(evidence.phase);
          const proof = { authorizationVerified: true, authorizationRef, isolationApplied: true, phase: evidence.phase, handoffId: evidence.handoffId, requestId: evidence.requestId, sessionId: evidence.sessionId, permissionRequestId: evidence.permissionRequestId, scopeSignature: evidence.scopeSignature, ...(evidence.assignmentDigest ? { assignmentDigest: evidence.assignmentDigest } : {}), expiresAt: fixedScopeProofExpiresAt, runnerId: 'temp-scoped-runner-v1' };
          if (mismatch === 'claim-to-create' && evidence.phase === 'claim') authorizationRef = 'temp-auth-v2';
          return proof;
        },
      };
      const { store } = openStoreWithOptions({ executionScopeProofAdapter: adapter });
      const { card, temporary } = await makeProject(store);
      const handoff = store.createHandoff({ requestId: randomUUID(), goal: '合成临时任务', cardId: card.id, agentId: temporary.id, temporaryReason: '限于本次协助' });
      const permission = store.createExecutionPermissionRequest({ handoffId: handoff.id, tools: ['project_files'], directories: ['reports'], domains: [], sideEffects: ['write_project_files'], terminalCommands: [] });
      const alternate = store.createExecutionPermissionRequest({ handoffId: handoff.id, tools: ['project_files'], directories: ['reports/other'], domains: [], sideEffects: ['write_project_files'], terminalCommands: [] });
      selectedId = permission.id;
      store.queueHandoffExecution(handoff.id);
      if (mismatch === 'agent-disabled') store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(temporary.id);
      if (mismatch === 'agent-project') store.db.prepare("UPDATE agents SET project_name='项目乙' WHERE id=?").run(temporary.id);
      if (mismatch === 'card-project') store.db.prepare("UPDATE workbench_cards SET project_name='项目乙' WHERE id=?").run(card.id);
      if (mismatch === 'permission-scope') selectedId = alternate.id;
      if (mismatch === 'authorization') authorizationRef = 'temp-auth-changed';
      const calls = { create: 0, prompt: 0 };
      const executor = new HandoffExecutor({ store, cwd: 'C:\\synthetic\\sessions', sessionController: { async create() { throw Error('ordinary-fallback'); }, async prompt() { throw Error('ordinary-fallback'); }, async *follow() {} }, scopedRunner: { runnerId: 'temp-scoped-runner-v1', async *follow() {}, async page() { return { records: [], hasMore: false }; }, async create() { calls.create++; return {}; }, async prompt() { calls.prompt++; return { accepted: true }; } } });
      await executor.start(handoff.id);
      expect(calls).toEqual({ create: 0, prompt: 0 });
      expect(store.getHandoff(handoff.id).execution.status).not.toBe('running');
      if (mismatch === 'claim-to-create') expect(phases).toContain('create');
      await executor.dispose();
    }
  });

  it('keeps the synthetic composer project-scoped and the fixture refuses to queue temporary assignments', async () => {
    const adapter = createFixtureAdapter();
    const workspace = await adapter.getWorkspace();
    const html = renderToStaticMarkup(React.createElement(HandoffComposer, { cards: workspace.cards, agents: workspace.agents, selectedCardId: 'fixture-card-1', goal: '合成目标', onGoalChange: () => {}, onTemporaryChange: () => {}, onSubmit: () => {}, onCreateCard: () => {}, onOpenCard: () => {}, onCancelDraft: () => {} }));
    expect(html).toContain('value="fixture-agent-2">资料整理员</option>');
    expect(html).not.toContain('value="fixture-agent-1">内容观察员</option>');
    const unassignedHtml = renderToStaticMarkup(React.createElement(HandoffComposer, { cards: [{ id: 'no-project', title: '未归属卡', projectName: null, responsibleAgentId: 'fixture-agent-1' }], agents: workspace.agents, selectedCardId: 'no-project', goal: '', onGoalChange: () => {}, onTemporaryChange: () => {}, onSubmit: () => {}, onCreateCard: () => {}, onOpenCard: () => {}, onCancelDraft: () => {} }));
    expect(unassignedHtml).toContain('未归属具名项目，不能指定临时执行者');

    const handoff = await adapter.createHandoff({ requestId: 'fixture-temporary-1', goal: '合成临时工作', cardId: 'fixture-card-1', agentId: 'fixture-agent-2', temporaryReason: '合成协助' });
    expect(handoff.snapshot).toMatchObject({ temporaryAssignment: { reason: '合成协助', scope: 'this_handoff_only' }, card: { responsibleAgentId: 'fixture-agent-1' }, agent: { id: 'fixture-agent-2' } });
    expect(await adapter.createHandoff({ requestId: 'fixture-temporary-1', goal: '合成临时工作', cardId: 'fixture-card-1', agentId: 'fixture-agent-2', temporaryReason: '合成协助' })).toEqual(handoff);
    await expect(adapter.executeHandoff(handoff.id)).rejects.toThrow('temporary-assignment-isolation-required');
    await expect(adapter.createHandoff({ requestId: 'fixture-temporary-2', goal: '无项目临时工作', cardId: 'fixture-card-4', agentId: 'fixture-agent-2', temporaryReason: '不允许' })).rejects.toThrow();
  });
});
