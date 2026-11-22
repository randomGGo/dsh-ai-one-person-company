import { afterEach, expect, it } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { SessionLifecycle } from '../src/host/session-lifecycle.mjs';
import { createContextGovernanceService } from '../src/host/context-governance.mjs';
import { createManagedSessionHistoryProjection } from '../src/host/managed-session-history-projection.mjs';
import { createManagedSessionChoiceService } from '../src/host/managed-session-choice.mjs';
import { createManagedSessionChoiceTools } from '../src/host/managed-session-choice-tools.mjs';

const roots = [];
const stores = [];
afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function nativeGrant(store, handoffId, maxModelRequests = 4) {
  const preview = store.previewNativeTextAuthorization({ handoffId, provider: 'synthetic-provider', model: 'synthetic-model' });
  return store.issueNativeTextAuthorization({ handoffId, authorizationId: randomUUID(), provider: 'synthetic-provider', model: 'synthetic-model',
    modelSelection: preview.modelSelection, expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }),
    snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest,
    expiresAt: Date.now() + 60_000, maxModelRequests, allowArchiveExcerpts: false });
}

function agent(sessionId) {
  const definitions = new Map();
  return { id: sessionId, session: { id: sessionId,
    requestHeader: () => ({ config: { provider: 'synthetic-provider', model: 'synthetic-model' } }) },
  ctx: { on() { return () => {}; }, tools: { modeFor: () => 'native',
    register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
    get(name, scope) { return scope === this.agent ? definitions.get(name) : definitions.get(name); } } }, async whenIdle() {} };
}

async function runOwnTaskReuse({ revokeBeforeBoundary = false, targetMaxRequests = 4, requestNewAfterReuse = false,
  interruptBeforeSecondRotation = false, unknownBeforeBoundary = false, replaceActorBeforeChoice = false,
  replaceReuseTargetAfterPacketAwait = false } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-session-own-task-reuse-'));
  roots.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  ensureDefaultOrganization(store);
  store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL)');
  const card = store.saveCard({ title: 'Synthetic task', projectName: 'Synthetic project', description: 'Owned task only' });
  const employee = await store.createAgent({ name: 'Synthetic employee', instructions: 'Use only approved task context.' });
  store.saveCard({ ...card, responsibleAgentId: employee.id });
  const source = store.createHandoff({ requestId: randomUUID(), goal: 'Completed source task', cardId: card.id, agentId: employee.id });
  const current = store.createHandoff({ requestId: randomUUID(), goal: 'Current owned task', cardId: card.id, agentId: employee.id });
  nativeGrant(store, source.id);
  const targetNative = nativeGrant(store, current.id, targetMaxRequests);
  const oldSessionId = 'synthetic-old-managed-session';
  const oldRequestId = randomUUID();
  const modelSelection = { source: 'dsh-default', selection: null };
  store.recordAgentSession({ employeeId: employee.id, taskId: source.id, sessionId: oldSessionId, stage: 'terminal',
    scopeDigest: createHash('sha256').update('source-scope').digest('hex'), modelSelection });
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=?,execution_started_at=? WHERE id=?`)
    .run(oldSessionId, oldRequestId, new Date().toISOString(), source.id);
  store.completeHandoffExecution(source.id, oldSessionId, { summary: 'Source task completed', metrics: [] }, oldRequestId);

  const projection = createManagedSessionHistoryProjection({ z });
  const histories = new Map();
  let history = projection.init({ sessionId: oldSessionId }, 0);
  for (const event of [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: oldRequestId }, content: [{ type: 'text', text: 'source prompt' }] } },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'source response' }] } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ]) history = projection.apply(history, event);
  histories.set(oldSessionId, history);

  const agents = new Map([[oldSessionId, agent(oldSessionId)]]);
  const initiators = new AsyncLocalStorage();
  const agentRegistry = { get: (id) => agents.get(id), currentInitiator: () => initiators.getStore(),
    withInitiator: (actor, operation) => initiators.run(actor, operation) };
  const managedSessionChoice = createManagedSessionChoiceService({ store, agentRegistry,
    getHistoryState: (sessionId) => histories.get(sessionId) ?? null, isOwnerAction: () => true });
  const preview = await managedSessionChoice.preview({ handoffId: current.id, sessionId: oldSessionId });
  const historyGrant = await managedSessionChoice.issue({ handoffId: current.id, sessionId: oldSessionId,
    expiresAt: targetNative.expiresAt - 1, expectedPreviewDigest: preview.previewDigest });

  let executor;
  const turnEvents = new Map();
  const streamReady = new Map();
  const requestBySession = new Map();
  let created = 0;
  let promptCount = 0;
  const sessionController = {
    async create({ sessionId }) {
      created += 1;
      const createdAgent = agent(sessionId);
      agents.set(sessionId, createdAgent);
      return { sessionId };
    },
    async prompt(request) {
      promptCount += 1;
      requestBySession.set(request.sessionId, request.requestId);
      const active = agents.get(request.sessionId);
      let resolveReady;
      const ready = new Promise((resolve) => { resolveReady = resolve; });
      streamReady.set(request.requestId, { ready, resolve: resolveReady });
      const handoff = store.getHandoff(current.id);
      let runningHistory = histories.get(request.sessionId) ?? projection.init({ sessionId: request.sessionId }, 0);
      const baseSeq = promptCount === 1 ? 0 : request.sessionId === oldSessionId ? 4 : 0;
      let events = [
        { type: 'turn/start', seq: baseSeq, data: { turn: promptCount } },
        { type: 'user/message', seq: baseSeq + 1, data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } },
      ];
      for (const event of events) runningHistory = projection.apply(runningHistory, event);
      histories.set(request.sessionId, runningHistory);
      const route = store.authorizeNativeModelRoute({ sessionId: request.sessionId, requestId: request.requestId,
        provider: 'synthetic-provider', model: 'synthetic-model' });
      expect(route.authorized).toBe(true);
      const admission = store.authorizeNativeModelRequest({ sessionId: request.sessionId, requestId: request.requestId,
        provider: 'synthetic-provider', model: 'synthetic-model' });
      expect(admission.authorized).toBe(true);
      if (promptCount === 1) {
        const choose = active.ctx.tools.get('workbench_choose_managed_session', active);
        expect(choose).toBeTruthy();
        await expect(agentRegistry.withInitiator(active, () => managedSessionChoice.listOwnTaskChoices({ handoffId: current.id,
          employeeId: 'wrong-employee', parentSessionId: request.sessionId, parentRequestId: request.requestId,
          parentAuthorizationId: targetNative.authorizationId, parentRoute: { provider: 'synthetic-provider', model: 'synthetic-model', modelSelection },
          assertCurrentActor: () => { if (agentRegistry.get(request.sessionId) !== active) throw new Error('stale-actor'); } })))
          .rejects.toThrow('managed-session-agent-own-task-scope-invalid');
        await expect(agentRegistry.withInitiator(active, () => choose.execute({ operation: 'choose-reuse', targetHandoffId: current.id,
          sessionId: oldSessionId, historyGrantId: 'missing-history-grant' }, { agent: active, name: choose.name })))
          .rejects.toThrow('managed-session-history-grant-invalid');
        const busyTarget = store.createHandoff({ requestId: randomUUID(), goal: 'Temporarily reserve the candidate', cardId: card.id, agentId: employee.id });
        const busyNative = nativeGrant(store, busyTarget.id);
        const busyPreview = await managedSessionChoice.preview({ handoffId: busyTarget.id, sessionId: oldSessionId });
        const busyGrant = await managedSessionChoice.issue({ handoffId: busyTarget.id, sessionId: oldSessionId,
          expiresAt: busyNative.expiresAt - 1, expectedPreviewDigest: busyPreview.previewDigest });
        await managedSessionChoice.choose({ mode: 'reuse', handoffId: busyTarget.id, sessionId: oldSessionId, grantId: busyGrant.grantId });
        const busyList = await agentRegistry.withInitiator(active, async () => JSON.parse((await choose.execute(
          { operation: 'list', targetHandoffId: current.id }, { agent: active, name: choose.name })).result));
        expect(busyList.choices).toEqual([]);
        store.chooseNewSessionForHandoff(busyTarget.id);
        const available = await agentRegistry.withInitiator(active, async () => JSON.parse((await choose.execute(
          { operation: 'list', targetHandoffId: current.id }, { agent: active, name: choose.name })).result));
        expect(available.choices).toHaveLength(1);
        expect(available.choices[0]).toMatchObject({ mode: 'reuse', sessionId: oldSessionId, grantId: historyGrant.grantId });
        const grantProject = store.db.prepare('SELECT target_project_name FROM workbench_managed_session_history_grants WHERE grant_id=?')
          .get(historyGrant.grantId).target_project_name;
        store.db.prepare('UPDATE workbench_managed_session_history_grants SET target_project_name=? WHERE grant_id=?')
          .run('Wrong project', historyGrant.grantId);
        await expect(agentRegistry.withInitiator(active, () => choose.execute({ operation: 'choose-reuse', targetHandoffId: current.id,
          sessionId: oldSessionId, historyGrantId: historyGrant.grantId }, { agent: active, name: choose.name })))
          .rejects.toThrow('managed-session-reuse-binding-invalid');
        store.db.prepare('UPDATE workbench_managed_session_history_grants SET target_project_name=? WHERE grant_id=?')
          .run(grantProject, historyGrant.grantId);
        if (replaceActorBeforeChoice) {
          shouldReplaceActorBeforeChoice = true;
          const replacement = agent(request.sessionId);
          await expect(agentRegistry.withInitiator(active, () => choose.execute({ operation: 'choose-reuse', targetHandoffId: current.id,
            sessionId: oldSessionId, historyGrantId: historyGrant.grantId }, { agent: active, name: choose.name })))
            .rejects.toThrow('managed-session-choice-tool-agent-stale');
          expect(store.getManagedSessionExecutionChoice(current.id)).toBeNull();
          expect(store.getManagedSessionReuseForHandoff(current.id)).toBeNull();
          agents.set(request.sessionId, replacement);
          await expect(agentRegistry.withInitiator(active, () => choose.execute({ operation: 'list', targetHandoffId: current.id },
            { agent: active, name: choose.name }))).rejects.toThrow('managed-session-choice-tool-not-authorized');
          agents.set(request.sessionId, active);
        }
        const selected = await agentRegistry.withInitiator(active, async () => JSON.parse((await choose.execute(
          { operation: 'choose-reuse', targetHandoffId: current.id, sessionId: oldSessionId, historyGrantId: historyGrant.grantId },
          { agent: active, name: choose.name })).result));
        expect(selected).toMatchObject({ status: 'reserved', sourceSessionId: oldSessionId, targetHandoffId: current.id });
        await expect(agentRegistry.withInitiator(active, () => choose.execute({ operation: 'choose-reuse', targetHandoffId: current.id,
          sessionId: oldSessionId, historyGrantId: historyGrant.grantId }, { agent: active, name: choose.name })))
          .rejects.toThrow('managed-session-agent-choice-already-selected');
        if (revokeBeforeBoundary) expect(managedSessionChoice.revoke({ grantId: historyGrant.grantId })).toMatchObject({ revoked: true });
        const currentTurnAdmission = store.authorizeNativeModelRequest({ sessionId: request.sessionId, requestId: request.requestId,
          provider: 'synthetic-provider', model: 'synthetic-model' });
        expect(currentTurnAdmission.authorized).toBe(true);
        expect(store.getHandoff(current.id).execution.sessionId).toBe(request.sessionId);
        expect(created).toBe(1);
        const state = store.getAgentSessionState({ employeeId: employee.id, taskId: current.id }).find((item) => item.isCurrent);
        const requestSwitch = active.ctx.tools.get('workbench_request_session_switch', active);
        expect(requestSwitch).toBeTruthy();
        const requested = await agentRegistry.withInitiator(active, async () => requestSwitch.execute({
          expectedBindingVersion: state.bindingVersion, reason: 'Use the selected approved managed session at the next safe boundary',
        }, { name: requestSwitch.name, agent: active }));
        expect(requested).toMatchObject({ status: 'requested' });
        if (unknownBeforeBoundary) store.db.prepare("UPDATE workbench_managed_session_reuse_assignments SET status='unknown' WHERE target_handoff_id=?")
          .run(current.id);
        events.push({ type: 'assistant/message', seq: baseSeq + 2, data: { turn: 1,
          message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: 'First request completed', metrics: [] }) }] } } },
        { type: 'turn/end', seq: baseSeq + 3, data: { turn: 1, reason: { kind: 'completed' } } });
        for (const event of events.slice(2)) runningHistory = projection.apply(runningHistory, event);
        histories.set(request.sessionId, runningHistory);
      } else {
        expect(request.requestId).not.toBe(oldRequestId);
        if (request.sessionId === oldSessionId) {
          if (requestNewAfterReuse) {
            const state = store.getAgentSessionState({ employeeId: employee.id, taskId: current.id }).find((item) => item.isCurrent);
            const requestSwitch = active.ctx.tools.get('workbench_request_session_switch', active);
            expect(requestSwitch).toBeTruthy();
            await agentRegistry.withInitiator(active, async () => requestSwitch.execute({
              expectedBindingVersion: state.bindingVersion, reason: 'Continue this task in a fresh governed session',
            }, { name: requestSwitch.name, agent: active }));
            if (interruptBeforeSecondRotation) store.db.prepare("UPDATE workbench_handoffs SET execution_status='interrupted' WHERE id=?").run(current.id);
          }
          events.push({ type: 'assistant/message', seq: baseSeq + 2, data: { turn: 2,
            message: { content: [{ type: 'text', text: JSON.stringify({ version: 1,
              summary: requestNewAfterReuse ? 'Reused session handed off safely' : 'Reused session completed current task', metrics: [] }) }] } } },
          { type: 'turn/end', seq: baseSeq + 3, data: { turn: 2, reason: { kind: 'completed' } } });
        } else {
          expect(request.sessionId).not.toBe(oldSessionId);
          events.push({ type: 'assistant/message', seq: baseSeq + 2, data: { turn: 3,
            message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: 'Fresh governed session completed task', metrics: [] }) }] } } },
          { type: 'turn/end', seq: baseSeq + 3, data: { turn: 3, reason: { kind: 'completed' } } });
        }
        for (const event of events.slice(2)) runningHistory = projection.apply(runningHistory, event);
        histories.set(request.sessionId, runningHistory);
      }
      turnEvents.set(request.requestId, events);
      resolveReady(events);
      return { accepted: true, requestId: request.requestId };
    },
    async *follow({ address }, signal) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const currentRequest = requestBySession.get(address.sessionId);
      const events = turnEvents.get(currentRequest) ?? await Promise.race([
        streamReady.get(currentRequest)?.ready ?? Promise.resolve(null),
        new Promise((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true })),
      ]);
      if (events) yield { type: 'snapshot', cursor: events.at(-1).seq,
        records: events.map((event) => ({ type: 'event', event })), hasMore: false };
    },
    async page() { return { records: [], hasMore: false }; },
  };
  const contextGovernance = createContextGovernanceService({ store,
    archiveMaintenance: { async getOwnerView(id) { return { id, status: 'written', currentMatchesProposal: true,
      proposalDigest: 'synthetic-digest', sourceId: current.id }; } },
    resolveAgentContext: (input) => executor.resolveAgentContext(input) });
  contextGovernance.saveCheckpoint({ handoffId: current.id, expectedVersion: 0, stage: 'work', progress: 'First turn finished.',
    blockers: [], nextStep: 'Continue on the approved session.', evidenceRefs: ['synthetic://checkpoint'], archiveDisposition: 'no-content-change' });
  const sessionLifecycle = new SessionLifecycle({ store, sessionController, agentRegistry, contextGovernance });
  if (replaceReuseTargetAfterPacketAwait) {
    const verifyResumePacketForPrompt = sessionLifecycle.verifyResumePacketForPrompt.bind(sessionLifecycle);
    sessionLifecycle.verifyResumePacketForPrompt = async (...args) => {
      const result = await verifyResumePacketForPrompt(...args);
      agents.set(oldSessionId, agent(oldSessionId));
      return result;
    };
  }
  let shouldReplaceActorBeforeChoice = false;
  const tools = createManagedSessionChoiceTools({ store, goalWorkflow: { get: () => null }, managedSessionChoice, agentRegistry,
    defineTool: (definition) => definition,
    resolveAgentContext: (input) => executor.resolveAgentContext(input),
    authorizeToolOperation: async ({ operation, sessionId }) => {
      if (shouldReplaceActorBeforeChoice && operation === 'choose-reuse') {
        shouldReplaceActorBeforeChoice = false;
        agents.set(sessionId, agent(sessionId));
      }
      return true;
    } });
  const sessionTitles = new Map();
  executor = new HandoffExecutor({ store, sessionController, agentRegistry, cwd: stateDir, contextGovernance, sessionLifecycle,
    getSessionTitle: () => ({
      get: async (session) => sessionTitles.get(session) ?? null,
      rename: async (session, title) => { sessionTitles.set(session, { title, source: { kind: 'user' } }); },
    }),
    defineTool: (definition) => definition, resolveExecutionModel: async () => modelSelection,
    resolveAdditionalAgentContext: ({ handoff, actorId, sessionId, requestId }) => ({ handoffId: handoff.id, taskId: handoff.id,
      actorId, sessionId, requestId, role: 'executor' }),
    authorizeNativeTaskRequest: () => true, authorizeNativeModelRoute: (input) => store.authorizeNativeModelRoute(input),
    loadTaskMemoryForPrompt: async () => ({ status: 'no-matching-documents', documents: [] }),
    getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true, nativeAuthorizationReady: true, requestIdentityReady: true }),
    verifyManagedSessionReuse: (input) => managedSessionChoice.verifyAtExecution(input), additionalAgentTools: [tools] });
  try {
    store.queueHandoffExecution(current.id);
    await executor.start(current.id);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const state = store.getHandoff(current.id).execution.status;
      const intent = store.getAgentSessionSwitchRequests({ taskId: current.id })[0];
      if (replaceReuseTargetAfterPacketAwait && promptCount === 1 && ['pending','interrupted'].includes(state)
        || requestNewAfterReuse && promptCount === 3 && state === 'completed'
        || !requestNewAfterReuse && !revokeBeforeBoundary && state === 'completed'
        || revokeBeforeBoundary && intent?.status === 'blocked') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const completed = store.getHandoff(current.id);
    const intent = store.getAgentSessionSwitchRequests({ taskId: current.id })[0];
    const reuse = store.getManagedSessionReuseForHandoff(current.id);
    if (replaceReuseTargetAfterPacketAwait) {
      expect(promptCount).toBe(1);
      expect(created).toBe(1);
      expect(completed.execution.sessionId).toBe(oldSessionId);
      expect(completed.execution.status).not.toBe('completed');
    } else if (revokeBeforeBoundary || targetMaxRequests === 2 || unknownBeforeBoundary) {
      expect(promptCount).toBe(1);
      expect(created).toBe(1);
      expect(completed.execution.sessionId).not.toBe(oldSessionId);
      expect(intent, JSON.stringify({ execution: completed.execution, intent, intents: store.getAgentSessionSwitchRequests({ taskId: current.id }), choice: store.getManagedSessionExecutionChoice(current.id), reuse }))
        .toMatchObject({ status: 'blocked', targetSessionId: null, targetRequestId: null });
      expect(reuse).toMatchObject({ sourceSessionId: oldSessionId,
        status: revokeBeforeBoundary ? 'revoked' : unknownBeforeBoundary ? 'unknown' : 'reserved' });
      expect(store.getNativeTextAuthorization(current.id).modelRequests).toBe(2);
    } else if (requestNewAfterReuse && interruptBeforeSecondRotation) {
      expect(promptCount).toBe(2);
      expect(created).toBe(1);
      expect(completed.execution.status).toBe('interrupted');
      expect(intent).toMatchObject({ status: 'blocked', targetSessionId: null, targetRequestId: null });
      expect(reuse).toMatchObject({ sourceSessionId: oldSessionId, status: 'unknown' });
    } else if (requestNewAfterReuse) {
      expect(promptCount, JSON.stringify({ execution: completed.execution, promptCount, created,
        intents: store.getAgentSessionSwitchRequests({ taskId: current.id }), reuse,
        sessions: store.getAgentSessionState({ employeeId: employee.id, taskId: current.id }) })).toBe(3);
      expect(created).toBe(2);
      expect(completed.execution).toMatchObject({ status: 'completed', result: { summary: 'Fresh governed session completed task' } });
      expect(completed.execution.sessionId).not.toBe(oldSessionId);
      expect(store.getManagedSessionReuseForHandoff(current.id)).toMatchObject({ sourceSessionId: oldSessionId, status: 'completed' });
      expect(store.db.prepare('SELECT task_id FROM workbench_agent_session_records WHERE session_id=?').get(oldSessionId).task_id).toBe(source.id);
      expect(intent.status).toBe('completed');
      expect(store.getAgentSessionSwitchRequests({ taskId: current.id }).filter((item) => item.status === 'completed')).toHaveLength(2);
    } else {
      expect(promptCount, JSON.stringify({ execution: completed.execution, promptCount, intent, choice: store.getManagedSessionExecutionChoice(current.id), reuse })).toBe(2);
      expect(created).toBe(1);
      expect(completed.execution).toMatchObject({ status: 'completed', sessionId: oldSessionId,
        result: { summary: 'Reused session completed current task' } });
      expect(completed.execution.requestId).not.toBe(oldRequestId);
      expect(store.getNativeTextAuthorization(current.id).modelRequests).toBe(3);
      expect(reuse).toMatchObject({ sourceSessionId: oldSessionId, status: 'completed' });
      expect(store.db.prepare('SELECT task_id FROM workbench_agent_session_records WHERE session_id=?').get(oldSessionId).task_id).toBe(source.id);
      expect(store.getAgentSessionState({ employeeId: employee.id, taskId: source.id })[0]).toMatchObject({ taskId: source.id, sessionId: oldSessionId });
      expect(store.getAgentSessionState({ employeeId: employee.id, taskId: current.id }).find((item) => item.isCurrent))
        .toMatchObject({ taskId: current.id, sessionId: oldSessionId, stage: 'terminal' });
      expect(intent).toMatchObject({ status: 'completed', targetSessionId: oldSessionId });
    }
  } finally { await executor.dispose(); }
}

it('registers reuse for its own ordinary task, then switches only after the governed safe boundary', async () => {
  await runOwnTaskReuse();
});

it('fails closed without creating or prompting when the selected grant is revoked before the safe boundary', async () => {
  await runOwnTaskReuse({ revokeBeforeBoundary: true });
});

it('fails closed before reuse when the target Native request budget is exhausted', async () => {
  await runOwnTaskReuse({ targetMaxRequests: 2 });
});

it('fails closed without creating or prompting when a selected reuse becomes unknown', async () => {
  await runOwnTaskReuse({ unknownBeforeBoundary: true });
});

it('keeps the existing governed new-session rotation available after a managed-session reuse', async () => {
  await runOwnTaskReuse({ requestNewAfterReuse: true });
});

it('does not rotate an interrupted handoff through the running own-task reuse assignment', async () => {
  await runOwnTaskReuse({ requestNewAfterReuse: true, interruptBeforeSecondRotation: true });
});

it('rechecks the original current-task actor after an awaited authorization step', async () => {
  await runOwnTaskReuse({ replaceActorBeforeChoice: true });
});

it('rechecks the same reused session agent after async resume-packet verification', async () => {
  await runOwnTaskReuse({ replaceReuseTargetAfterPacketAwait: true });
});
