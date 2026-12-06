import { afterEach, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createTaskContinuationService } from '../src/host/task-continuation.mjs';
import { createContextGovernanceService } from '../src/host/context-governance.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { buildTaskContinuationEvidence } from '../src/client/task-continuation.mjs';

const directories = [];
const stores = [];
const ownerActorId = 'synthetic-owner';
const sourceSessionId = 'session-cold-worker';
const sourceRequestId = 'request-cold-worker';
const modelSelection = { source: 'agent', selection: { provider: 'synthetic', model: 'frozen-model' } };
const modelRouteDigest = createHash('sha256').update(JSON.stringify({ provider: 'synthetic', model: 'frozen-model' }), 'utf8').digest('hex');

const turnEvents = (requestId = sourceRequestId) => [
  { type: 'turn/start', seq: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'private prompt' }] } },
  { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: 'private answer' }] } } },
  { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
];

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function fixture({ events = turnEvents(), maxConcurrent = 1, park = false, extraUsage = false,
  checkpointVersion = 2, authorizationValid = true, executorThrows = false, snapshotLimit = Number.POSITIVE_INFINITY,
  executionSourceId = null, realStoreContinuation = false, executorLaunch = null, nativeSessionSettings = null, sessionSettingsService = null } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'task-continuation-'));
  directories.push(directory);
  const store = new WorkbenchStore(directory, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  if (realStoreContinuation) createArchiveWorkspace({ store, stateDir: directory, discoveryRoots: [] });
  store.setExecutionConcurrency(maxConcurrent);
  const card = store.saveCard({ title: 'Synthetic continuation', projectName: 'Synthetic', description: 'Bounded fixture only' });
  const employee = await store.createAgent({ name: 'Synthetic employee' });
  const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Continue synthetic interrupted task', cardId: card.id, agentId: employee.id });
  if (realStoreContinuation) {
    const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: 'synthetic', model: 'frozen-model' });
    store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: 'owner-grant-1',
      expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }), snapshotDigest: preview.snapshotDigest,
      instructionsDigest: preview.instructionsDigest, modelSelection: preview.modelSelection, provider: 'synthetic', model: 'frozen-model',
      expiresAt: Date.now() + 60_000, maxModelRequests: 3, allowArchiveExcerpts: false });
    if (nativeSessionSettings) store.chooseNewSessionForHandoff(handoff.id, nativeSessionSettings);
  }
  store.queueHandoffExecution(handoff.id);
  store.claimNextQueuedExecution(sourceRequestId, sourceSessionId, handoff.id);
  store.recordAgentSession({ employeeId: employee.id, taskId: handoff.id, handoffId: handoff.id,
    sessionId: sourceSessionId, scopeDigest: realStoreContinuation
      ? createHash('sha256').update(JSON.stringify({ handoffId: handoff.id, agentId: handoff.agentId, snapshot: handoff.snapshot,
        modelSelection: store.getNativeTextAuthorization(handoff.id).modelSelection }), 'utf8').digest('hex') : 'a'.repeat(64),
    modelSelection: realStoreContinuation ? store.getNativeTextAuthorization(handoff.id).modelSelection : modelSelection });
  store.markHandoffRunning(handoff.id);
  let governanceEvent = null;
  if (park) {
    createContextGovernanceService({ store });
    governanceEvent = store.recordAgentSessionGovernanceEvent({ taskId: handoff.id, sessionId: sourceSessionId,
      requestId: sourceRequestId, eventType: 'compaction/start', eventSeq: 3 });
  }
  if (park) store.parkExecutionSlot({ handoffId: handoff.id, sessionId: sourceSessionId, requestId: sourceRequestId,
    terminalSeq: 4, terminalTurn: '1', terminalReason: 'completed', idleConfirmed: true,
    noOtherRequests: true, executionSourceId: null });
  else store.failHandoffExecution(handoff.id, 'synthetic cold restart interruption', 'interrupted');
  if (executionSourceId !== null) store.db.prepare('UPDATE workbench_handoffs SET execution_source_id=? WHERE id=?').run(executionSourceId, handoff.id);
  if (governanceEvent) store.acknowledgeSessionGovernanceEvent({ eventId: governanceEvent.eventId,
    expectedStatus: 'required', assessmentId: 'synthetic-archive-assessment' });
  if (extraUsage) {
    const listUsages = store.listAgentSessionUsages.bind(store);
    store.listAgentSessionUsages = (...args) => [...listUsages(...args), { taskId: 'other-task', employeeId: employee.id,
      sessionId: sourceSessionId, requestId: 'other-request', status: 'running' }];
  }

  let currentCheckpointVersion = checkpointVersion;
  let packetDigest = 'b'.repeat(64);
  let authorizationIsValid = authorizationValid;
  let authorizationVersion = 1;
  let clockNow = Date.now();
  let grantExpiresAt = clockNow + 60_000;
  const packet = () => ({ status: 'ready', handoffId: handoff.id, packetVersion: 7,
    checkpointVersion: currentCheckpointVersion, summaryDigest: packetDigest,
    executionBinding: { sessionId: sourceSessionId, requestId: sourceRequestId, status: 'interrupted', resultDigest: null,
      sessionBinding: [{ employeeId: handoff.agentId, taskId: handoff.id, handoffId: handoff.id,
        sessionId: sourceSessionId, isCurrent: true, bindingVersion: 1 }] },
    checkpoint: { stage: 'analysis', progress: 'known work', blockers: [], nextStep: 'continue from the next step', evidenceRefs: ['synthetic://evidence'] },
    archive: { status: 'written', archiveSummary: 'synthetic reviewed stage', archiveEvidenceRefs: ['synthetic://archive'] } });
  const contextGovernance = {
    get() { return { handoffId: handoff.id, version: currentCheckpointVersion, stage: 'analysis' }; },
    async prepareRotation() { return { status: 'ready', packetVersion: 7, summaryDigest: packetDigest }; },
    async readResumePacket() { return packet(); },
  };
  let pageCalls = 0;
  let releaseContinuationFollow;
  let continuationPromptSent = false;
  let continuationRequestId = null;
  const continuationPromptAccepted = new Promise((resolve) => { releaseContinuationFollow = resolve; });
  const historyController = {
    async *follow() {
      if (continuationPromptSent) {
        await continuationPromptAccepted;
        const requestId = continuationRequestId;
        const continuedEvents = [
          { type: 'turn/start', seq: 10, data: { turn: 2 } },
          { type: 'user/message', seq: 11, data: { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'new continuation request' }] } },
          { type: 'assistant/message', seq: 12, data: { turn: 2, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: 'synthetic continuation finished', metrics: [] }) }] } } },
          { type: 'turn/end', seq: 13, data: { turn: 2, reason: { kind: 'completed' } } },
        ];
        yield { type: 'snapshot', cursor: 13, hasMore: false, records: continuedEvents.map((event) => ({ event })) };
        return;
      }
      const limit = Number.isFinite(snapshotLimit) ? snapshotLimit : events.length;
      const records = events.slice(-limit);
      yield { type: 'snapshot', cursor: events.at(-1)?.seq ?? 0, hasMore: events.length > records.length,
        records: records.map((event) => ({ event })) };
    },
    async page({ beforeSeq, maxMessages }) {
      pageCalls += 1;
      const available = events.filter((event) => event.seq < beforeSeq);
      const records = available.slice(-maxMessages);
      return { records: records.map((event) => ({ event })), hasMore: available.length > records.length };
    },
  };
  const liveAgents = new Map();
  const agentRegistry = { get: (sessionId) => liveAgents.get(sessionId) ?? null, liveAgents };
  const grantArgs = ({ authorizationId = `owner-grant-${authorizationVersion}` } = {}) => authorizationIsValid ? (realStoreContinuation
    ? store.getNativeTextAuthorization(handoff.id)
    : ({
    handoffId: handoff.id, employeeId: handoff.agentId, authorizationId,
    snapshotDigest: 'd'.repeat(64), instructionsDigest: 'e'.repeat(64),
    expiresAt: grantExpiresAt, revokedAt: null, maxModelRequests: 3, modelRequests: 0,
    modelSelection, provider: 'synthetic', model: 'frozen-model', modelRouteDigest,
    allowArchiveExcerpts: false, archiveScopeDigest: null })) : ({ authorized: false, reason: 'owner-grant-missing' });

  let createCount = 0;
  let promptCount = 0;
  let shouldThrowAfterStart = executorThrows;
  const service = createTaskContinuationService({ store, sessionController: historyController, agentRegistry, contextGovernance,
    nativeSessionSettings: sessionSettingsService,
    now: () => clockNow,
    isOwnerAction: () => ({ authorized: true, actorId: ownerActorId }),
    authorizeOwnerContinuation: async ({ phase, authorizationId }) => grantArgs({ authorizationId: phase === 'validate' ? authorizationId : undefined }),
    startOwnerApprovedContinuation: async ({ handoffId: targetId, receiptId }) => {
      createCount += 1;
      const receipt = store.db.prepare(`SELECT status FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?`).get(receiptId);
      expect(receipt?.status).toBe('launch_claimed');
      if (executorLaunch) return executorLaunch({ handoffId: targetId, receiptId, resumePacket: JSON.parse(store.db.prepare(
        'SELECT packet_json FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?').get(receiptId).packet_json) });
      if (realStoreContinuation) {
        const current = store.getHandoff(targetId);
        const targetSessionId = current.execution.sessionId;
        const targetRequestId = `new-request-${createCount}`;
        store.startOwnerTaskContinuation({ receiptId, handoffId: targetId, fromSessionId: current.execution.sessionId,
          fromRequestId: current.execution.requestId, targetSessionId, targetRequestId });
        promptCount += 1;
        if (shouldThrowAfterStart) throw new Error('synthetic prompt outcome unknown');
        return { status: 'accepted', targetSessionId, targetRequestId, handoffId: targetId };
      }
      const targetSessionId = `new-session-${createCount}`;
      const targetRequestId = `new-request-${createCount}`;
      store.db.prepare(`UPDATE workbench_owner_task_continuation_receipts SET status='bound',target_session_id=?,target_request_id=?,updated_at=? WHERE receipt_id=? AND status='launch_claimed'`)
        .run(targetSessionId, targetRequestId, new Date().toISOString(), receiptId);
      promptCount += 1;
      if (shouldThrowAfterStart) throw new Error('synthetic prompt outcome unknown');
      return { status: 'accepted', targetSessionId, targetRequestId, handoffId: targetId };
    },
  });
  if (!realStoreContinuation) store.reserveOwnerTaskContinuation = (input) => {
    if (store.getExecutionSourceId(input.handoffId, input.fromRequestId, input.fromSessionId) !== null) return { reserved: false, reason: 'execution-source-unsupported' };
    const current = store.getHandoff(input.handoffId);
    const binding = store.getAgentSessionState({ employeeId: input.employeeId, taskId: input.handoffId }).find((item) => item.isCurrent);
    const actualPark = store.getExecutionSlotPark(input.handoffId);
    if (current.execution.status !== 'interrupted' || current.execution.sessionId !== input.fromSessionId
      || current.execution.requestId !== input.fromRequestId || binding?.bindingVersion !== input.expectedBindingVersion
      || (actualPark?.version ?? null) !== input.parkVersion) return { reserved: false, reason: 'continuation-cas-conflict' };
    const counts = store.getExecutionSettings();
    if (actualPark?.status === 'parked') {
      if (counts.activeCount >= counts.maxConcurrent) return { reserved: false, reason: 'execution-slot-full' };
      const reclaimed = store.reclaimParkedExecutionSlot({ handoffId: input.handoffId, sessionId: input.fromSessionId,
        requestId: input.fromRequestId, expectedVersion: input.parkVersion });
      if (!reclaimed.claimed) return { reserved: false, reason: reclaimed.reason };
    } else if (counts.activeCount - (input.parkVersion === null ? 1 : 0) >= counts.maxConcurrent) {
      return { reserved: false, reason: 'execution-slot-full' };
    }
    const changed = store.db.prepare(`UPDATE workbench_owner_task_continuation_receipts SET status='launch_claimed',updated_at=? WHERE receipt_id=? AND status='approved'`)
      .run(new Date().toISOString(), input.receiptId);
    return Number(changed.changes) === 1 ? { reserved: true, status: 'launch_claimed', parkVersionAfter: store.getExecutionSlotPark(input.handoffId)?.version ?? null } : { reserved: false, reason: 'continuation-receipt-cas-conflict' };
  };
  store.setCheckpointVersion = (version, digestValue = packetDigest) => { currentCheckpointVersion = version; packetDigest = digestValue; };
  store.setAuthorizationValid = (value) => { authorizationIsValid = value; };
  store.advanceTime = (milliseconds) => { clockNow += milliseconds; };
  store.renewAuthorization = () => { authorizationVersion += 1; authorizationIsValid = true; grantExpiresAt = clockNow + 60_000; };
  store.setHistory = (next) => { events.splice(0, events.length, ...next); };
  store.setExecutorThrows = (value) => { shouldThrowAfterStart = value; };
  return { store, handoff, service, packet, contextGovernance, grantArgs, historyController, agentRegistry,
    markContinuationPrompt(requestId) { continuationRequestId = requestId; continuationPromptSent = true; releaseContinuationFollow(); },
    get pageCalls() { return pageCalls; }, get calls() { return { createCount, promptCount }; } };
}

function expected(review) {
  return buildTaskContinuationEvidence(review);
}

function createRestartedContinuationService(f, store) {
  const contextGovernance = { ...f.contextGovernance,
    async readResumePacket(handoffId, packetVersion, checkpointVersion) {
      const current = store.getHandoff(handoffId);
      const binding = store.getAgentSessionState({ employeeId: current.agentId, taskId: handoffId }).find((item) => item.isCurrent);
      return { ...f.packet(), handoffId, packetVersion, checkpointVersion,
        executionBinding: { sessionId: current.execution.sessionId, requestId: current.execution.requestId,
          status: current.execution.status, resultDigest: null, sessionBinding: [binding] } };
    } };
  return createTaskContinuationService({ store, sessionController: f.historyController, agentRegistry: f.agentRegistry,
    contextGovernance,
    isOwnerAction: () => ({ authorized: true, actorId: ownerActorId }),
    authorizeOwnerContinuation: async ({ authorizationId }) => {
      const grant = store.getNativeTextAuthorization(f.handoff.id);
      return authorizationId && grant.authorizationId !== authorizationId ? { authorized: false, reason: 'authorization-changed' } : grant;
    }, startOwnerApprovedContinuation: async () => { throw new Error('not-launching-recovery-test-approval'); } });
}

describe('Owner approved cold task continuation', () => {
  it('migrates legacy receipt tables on reopen and retains the unique unresolved-attempt index', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'task-continuation-migration-'));
    directories.push(directory);
    const initial = new WorkbenchStore(directory);
    const table = 'workbench_owner_task_continuation_receipts';
    initial.db.exec(`CREATE TABLE ${table} (
      receipt_id TEXT PRIMARY KEY, handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id),
      employee_id TEXT NOT NULL, from_session_id TEXT NOT NULL, from_request_id TEXT NOT NULL,
      binding_version INTEGER NOT NULL, park_version INTEGER, terminal_seq INTEGER NOT NULL, terminal_reason TEXT NOT NULL,
      terminal_turn_json TEXT NOT NULL, snapshot_cursor INTEGER NOT NULL, source_evidence_digest TEXT NOT NULL,
      checkpoint_version INTEGER NOT NULL, packet_version INTEGER NOT NULL, summary_digest TEXT NOT NULL,
      packet_json TEXT NOT NULL, owner_actor_id TEXT NOT NULL, original_result_reviewed INTEGER NOT NULL DEFAULT 0,
      authorization_id TEXT NOT NULL, authorization_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('approved','cancelled','launch_claimed','bound','started','outcome_unknown')),
      target_session_id TEXT, target_request_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX workbench_owner_task_continuation_one_open ON ${table}(handoff_id)
      WHERE status IN ('approved','launch_claimed','bound','outcome_unknown');`);
    initial.close();

    const reopened = new WorkbenchStore(directory);
    stores.push(reopened);
    createTaskContinuationService({ store: reopened,
      sessionController: { async *follow() {}, async page() { return { records: [], hasMore: false }; } },
      agentRegistry: { get: () => null }, contextGovernance: { get() {}, prepareRotation() {}, readResumePacket() {} },
      isOwnerAction: () => ({ authorized: true, actorId: ownerActorId }),
      authorizeOwnerContinuation: async () => ({}), startOwnerApprovedContinuation: async () => ({}) });
    const columns = reopened.db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
    const index = reopened.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='workbench_owner_task_continuation_one_open'").get();
    expect(columns).toContain('superseded_by_receipt_id');
    expect(index.sql).toContain('WHERE superseded_by_receipt_id IS NULL AND status IN');
    expect(index.sql).toContain("status IN ('approved','launch_claimed','bound','outcome_unknown')");
  });

  it('sends one packet-derived prompt through the real executor on the current managed session', async () => {
    let executor;
    let promptRequest = null;
    const f = await fixture({ realStoreContinuation: true, executorLaunch: (input) => executor.startOwnerApprovedContinuation(input) });
    const agent = { id: sourceSessionId, session: { id: sourceSessionId, requestHeader: () => ({ config: {} }) },
      ctx: { on: () => () => {}, tools: { modeFor: () => 'native', register: () => () => {}, get: () => null } }, whenIdle: async () => {} };
    f.agentRegistry.liveAgents.set(sourceSessionId, agent);
    const contextGovernance = { get: () => null, saveCheckpointAsAgent() {}, prepareRotationAsAgent() {}, readResumePacket() {},
      recordRuntimeStatus() {}, verifyResumePacketForTransition: async () => ({ status: 'ready', transitionVerified: true }) };
    const controller = { ...f.historyController,
      async create() { throw new Error('same-session continuation must not create a session'); },
      async prompt(request) { promptRequest = request; f.markContinuationPrompt(request.requestId); return { accepted: true }; } };
    f.store.assertExecutionIsolation = () => ({ mode: 'synthetic' });
    executor = new HandoffExecutor({ store: f.store, sessionController: controller, cwd: 'synthetic', agentRegistry: f.agentRegistry,
      contextGovernance, sessionLifecycle: { getState() {}, requestSwitch() {}, verifyResumePacketForPrompt: async () => true },
      defineTool: (definition) => definition, resolveAgentContext: () => null,
      resolveExecutionModel: async () => ({ source: 'dsh-default', selection: null }),
      getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true, nativeAuthorizationReady: true, requestIdentityReady: true }),
      authorizeNativeModelRoute: async () => ({ authorized: true }), authorizeNativeTaskRequest: () => true,
      loadTaskMemoryForPrompt: async () => ({ status: 'no-matching-documents', documents: [] }) });
    executor.contextGovernanceTools = { install: () => () => {}, allows: () => true };
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    const approved = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(inspected.review), confirmOriginalResultReviewed: true });
    const continued = await f.service.continue({ receiptId: approved.receiptId });
    expect(continued.status).toBe('started');
    expect(promptRequest, JSON.stringify(continued.result?.execution ?? continued)).not.toBeNull();
    expect(promptRequest.sessionId).toBe(sourceSessionId);
    expect(promptRequest.requestId).not.toBe(sourceRequestId);
    expect(promptRequest.content[0].text).toContain('同一正式任务的当前 DSH 会话');
    expect(promptRequest.content[0].text).toContain('已完成进度：known work');
    expect(promptRequest.content[0].text).toContain('下一步：continue from the next step');
    expect(promptRequest.content[0].text).not.toContain('private prompt');
    for (let i = 0; i < 20 && f.store.getHandoff(f.handoff.id).execution.status !== 'completed'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(f.store.getHandoff(f.handoff.id).execution.status, JSON.stringify(f.store.getHandoff(f.handoff.id).execution)).toBe('completed');
    expect(f.store.db.prepare('SELECT count(*) AS count FROM workbench_owner_task_continuation_receipts WHERE status IN (\'bound\',\'started\')').get().count).toBe(1);
    await executor.dispose();
  });

  it('does not report a continuation as started when Executor failed before prompt intent', async () => {
    const f = await fixture({ realStoreContinuation: true, executorLaunch: async () => ({ execution: {
      status: 'failed', sessionId: sourceSessionId, requestId: 'synthetic-unstarted-request', promptIntentAt: null,
      error: 'synthetic authorization revoked before prompt',
    } }) });
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    const approved = await f.service.approve({ handoffId: f.handoff.id,
      expectedEvidence: expected(inspected.review), confirmOriginalResultReviewed: true });
    const continued = await f.service.continue({ receiptId: approved.receiptId });
    expect(continued).toMatchObject({ status: 'blocked', blockedReason: 'synthetic authorization revoked before prompt', outcomeUnknown: true });
    expect(f.store.db.prepare('SELECT status FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
      .get(approved.receiptId).status).toBe('outcome_unknown');
    expect(f.calls).toMatchObject({ createCount: 1, promptCount: 0 });
  });

  it('rotates to a new managed session when cold startup has no source agent', async () => {
    let executor;
    let promptRequest = null;
    const f = await fixture({ realStoreContinuation: true, executorLaunch: (input) => executor.startOwnerApprovedContinuation(input) });
    const governance = createContextGovernanceService({ store: f.store });
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    const approved = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(inspected.review), confirmOriginalResultReviewed: true });
    const packetJson = f.store.db.prepare('SELECT packet_json FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
      .get(approved.receiptId).packet_json;
    f.store.db.prepare('INSERT INTO workbench_context_governance (handoff_id,version,checkpoint_json,updated_at) VALUES (?,?,?,?)')
      .run(f.handoff.id, 2, JSON.stringify({ stage: 'analysis', progress: 'known work', blockers: [], nextStep: 'continue from the next step',
        evidenceRefs: ['synthetic://evidence'], archiveDisposition: 'required', archiveStatus: 'written',
        savedBy: { kind: 'owner', actorId: null, sessionId: null } }), new Date().toISOString());
    f.store.db.prepare('INSERT INTO workbench_context_rotation_packets (handoff_id,packet_version,checkpoint_version,packet_json,created_at) VALUES (?,?,?,?,?)')
      .run(f.handoff.id, 7, 2, packetJson, new Date().toISOString());
    const contextGovernance = { ...governance,
      verifyResumePacketForTransition: async (_id, _version, _checkpoint) => ({ status: 'ready', transitionVerified: true,
        summaryDigest: f.packet().summaryDigest }) };
    let createCount = 0;
    const newAgent = (sessionId) => ({ id: sessionId, session: { id: sessionId, requestHeader: () => ({ config: {} }) },
      ctx: { on: () => () => {}, tools: { modeFor: () => 'native', register: () => () => {}, get: () => null } }, whenIdle: async () => {} });
    const controller = { ...f.historyController,
      async create({ sessionId }) { createCount += 1; f.agentRegistry.liveAgents.set(sessionId, newAgent(sessionId)); return { sessionId }; },
      async prompt(request) { promptRequest = request; f.markContinuationPrompt(request.requestId); return { accepted: true }; } };
    f.store.assertExecutionIsolation = () => ({ mode: 'synthetic' });
    executor = new HandoffExecutor({ store: f.store, sessionController: controller, cwd: 'synthetic', agentRegistry: f.agentRegistry,
      contextGovernance, sessionLifecycle: { getState() {}, requestSwitch() {}, verifyResumePacketForPrompt: async () => true },
      defineTool: (definition) => definition, resolveAgentContext: () => null,
      resolveExecutionModel: async () => ({ source: 'dsh-default', selection: null }),
      getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true, nativeAuthorizationReady: true, requestIdentityReady: true }),
      authorizeNativeModelRoute: async () => ({ authorized: true }), authorizeNativeTaskRequest: () => true,
      loadTaskMemoryForPrompt: async () => ({ status: 'no-matching-documents', documents: [] }) });
    executor.contextGovernanceTools = { install: () => () => {}, allows: () => true };
    const continued = await f.service.continue({ receiptId: approved.receiptId });
    expect(continued.status).toBe('started');
    expect(promptRequest.sessionId).not.toBe(sourceSessionId);
    expect(promptRequest.requestId).not.toBe(sourceRequestId);
    expect(promptRequest.content[0].text).toContain('同一正式任务的新 DSH 会话');
    expect(createCount).toBe(1);
    expect(f.store.getAgentSessionState({ employeeId: f.handoff.agentId, taskId: f.handoff.id })
      .find((item) => item.isCurrent)?.sessionId).toBe(promptRequest.sessionId);
    await executor.dispose();
  });

  it('reconciles a late original result to completed without prompting again', async () => {
    const events = [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: sourceRequestId }, content: [{ type: 'text', text: 'private original prompt' }] } },
      { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary: 'late original result', metrics: [] }) }] } } },
      { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const f = await fixture({ realStoreContinuation: true, events });
    const executor = new HandoffExecutor({ store: f.store, sessionController: f.historyController, cwd: 'synthetic', agentRegistry: f.agentRegistry });
    try {
      await executor.refresh(f.handoff.id);
      for (let i = 0; i < 20 && f.store.getHandoff(f.handoff.id).execution.status !== 'completed'; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'completed', result: { summary: 'late original result' } });
      expect(await f.service.inspect({ handoffId: f.handoff.id })).toMatchObject({ status: 'original_result_found',
        originalResult: { result: { summary: 'late original result' } } });
      expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
    } finally { await executor.dispose(); }
  });

  it('closes only the unused approval for an original result, including a previously captured result', async () => {
    const f = await fixture({ realStoreContinuation: true });
    const inspection = await f.service.inspect({ handoffId: f.handoff.id });
    const approved = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(inspection.review), confirmOriginalResultReviewed: true });
    expect(approved.status).toBe('approved');
    const receipt = () => f.service.getReceipt(approved.receiptId);
    const events = turnEvents();
    events[2].data.message.content[0].text = JSON.stringify({ version: 1, summary: 'late original result', metrics: [] });
    f.store.setHistory(events);

    const read = () => f.service.inspect({ handoffId: f.handoff.id });
    const [first, repeated] = await Promise.all([read(), read()]);
    expect(first).toMatchObject({ status: 'original_result_found', originalResult: { result: { summary: 'late original result' } } });
    expect(repeated).toEqual(first);
    expect(f.store.db.prepare('SELECT count(*) AS count FROM workbench_owner_task_continuation_result_receipts').get().count).toBe(1);
    expect(receipt()).toMatchObject({ status: 'cancelled', targetSessionId: null, targetRequestId: null });

    const setReceipt = f.store.db.prepare('UPDATE workbench_owner_task_continuation_receipts SET status=?,from_request_id=? WHERE receipt_id=?');
    setReceipt.run('approved', 'other-source-request', approved.receiptId);
    expect(await read()).toEqual(first);
    expect(receipt()).toMatchObject({ status: 'approved', fromRequestId: 'other-source-request' });
    setReceipt.run('outcome_unknown', sourceRequestId, approved.receiptId);
    expect(await read()).toEqual(first);
    expect(receipt().status).toBe('outcome_unknown');

    setReceipt.run('approved', sourceRequestId, approved.receiptId);
    expect(await read()).toEqual(first);
    expect(receipt().status).toBe('cancelled');
    expect(await f.service.continue({ receiptId: approved.receiptId })).toMatchObject({ status: 'blocked' });
    expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'completed', requestId: sourceRequestId });
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
  });

  it('blocks an unknown terminal reason without creating an approval or prompt', async () => {
    const events = turnEvents().map((event) => event.type === 'turn/end'
      ? { ...event, data: { ...event.data, reason: { kind: 'unknown-terminal' } } } : event);
    const f = await fixture({ events });
    expect(await f.service.inspect({ handoffId: f.handoff.id })).toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-turn-end-reason-unsupported' });
    expect(f.store.db.prepare('SELECT count(*) AS count FROM workbench_owner_task_continuation_receipts').get().count).toBe(0);
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
  });

  it('uses the real SQLite reservation and binds a fresh request to the same task and session', async () => {
    const f = await fixture({ realStoreContinuation: true });
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    const approved = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(inspected.review), confirmOriginalResultReviewed: true });
    const continued = await f.service.continue({ receiptId: approved.receiptId });
    expect(continued.status).toBe('started');
    expect(f.store.getHandoff(f.handoff.id).execution).toMatchObject({ status: 'starting', sessionId: sourceSessionId, requestId: 'new-request-1' });
    expect(f.store.db.prepare('SELECT status,target_session_id,target_request_id FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
      .get(approved.receiptId)).toMatchObject({ status: 'started', target_session_id: sourceSessionId, target_request_id: 'new-request-1' });
    expect(f.calls).toEqual({ createCount: 1, promptCount: 1 });
    expect(() => f.store.startOwnerTaskContinuation({ receiptId: approved.receiptId, handoffId: f.handoff.id, fromSessionId: sourceSessionId,
      fromRequestId: sourceRequestId, targetSessionId: sourceSessionId, targetRequestId: sourceRequestId })).toThrow('continuation-request-reuse-forbidden');
  });

  it('prompts for missing progress before requiring new settings for an offline session', async () => {
    const f = await fixture({ realStoreContinuation: true, checkpointVersion: null, nativeSessionSettings: {
      workspaceId: 'synthetic-resume-workspace', workspacePath: '/synthetic/resume', workspaceCanonicalPath: '/synthetic/resume',
      permissionPreset: 'read-only', presetSpec: { sandbox: 'read-only', approval: 'ask' },
    } });
    const inspect = () => f.service.inspect({ handoffId: f.handoff.id });
    expect(await inspect()).toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-checkpoint-missing' });

    f.store.setCheckpointVersion(1);
    expect(await inspect()).toMatchObject({ status: 'blocked', blockedReason: 'continuation-native-session-settings-reselection-required' });
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
  });

  it('requires an explicit offline selection and rejects changed settings before claiming a launch', async () => {
    const presetSpec = { sandbox: 'read-only', approval: 'ask' };
    const original = { workspaceId: 'one', workspacePath: '/one', workspaceCanonicalPath: '/one', permissionPreset: 'read-only', presetSpec };
    let destination = '/two';
    const nativeSessionSelection = { workspaceId: 'two', permissionPreset: 'read-only' };
    let f;
    f = await fixture({ realStoreContinuation: true, nativeSessionSettings: original,
      executorLaunch: ({ receiptId }) => {
        f.store.db.prepare("UPDATE workbench_owner_task_continuation_receipts SET status='bound' WHERE receipt_id=?").run(receiptId);
        return { status: 'accepted' };
      }, sessionSettingsService: {
      options: () => ({ workspaces: [{ id: 'two', title: 'Replacement' }], permissionPresets: [{ value: 'read-only' }] }),
      bind: input => ({ ...input, workspacePath: destination, workspaceCanonicalPath: destination, presetSpec }),
    } });
    const request = { handoffId: f.handoff.id };
    const first = await f.service.inspect(request);
    expect(first).toMatchObject({ status: 'reviewable', nativeSessionSettingsOptions: { workspaces: [{ id: 'two' }] } });
    const input = { ...request, expectedEvidence: expected(first.review), confirmOriginalResultReviewed: true };
    expect(await f.service.approve(input)).toMatchObject({ status: 'blocked',
      blockedReason: 'continuation-native-session-settings-reselection-required' });
    const approved = await f.service.approve({ ...input, nativeSessionSelection });
    expect(approved.status).toBe('approved');
    const receipt = f.service.getReceipt(approved.receiptId);
    expect(receipt.authorization.nativeReselection).toMatchObject({
      selection: { ...nativeSessionSelection, workspaceCanonicalPath: '/two', nativeAuthorizationId: receipt.authorizationId },
      sourceSelection: original,
    });
    expect(await f.service.inspect(request)).toMatchObject({ existingNativeSelection: nativeSessionSelection, existingReceiptEvidenceMatches: true });
    expect(f.store.getManagedSessionExecutionChoice(f.handoff.id).nativeSessionSettings).toMatchObject(original);
    destination = '/changed';
    expect(await f.service.inspect(request)).toMatchObject({ existingReceiptEvidenceMatches: false });
    expect(await f.service.continue({ receiptId: approved.receiptId })).toMatchObject({
      status: 'blocked', blockedReason: 'continuation-native-session-settings-changed',
    });
    expect(f.service.getReceipt(approved.receiptId).status).toBe('approved');
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });

    expect(receipt.authorization.explicitDataScope.nativeReselectionDigest).toMatch(/^[a-f0-9]{64}$/);
    destination = '/two';
    const launch = () => f.service.continue({ receiptId: approved.receiptId });
    const results = await Promise.all([launch(), launch()]);
    expect(results.map(result => result.status).sort()).toEqual(['blocked', 'started']);
    expect(f.calls.createCount).toBe(1);
  });

  it.each([false, true])('requires a separate continuation grant after exhaustion (explicit session settings: %s)', async (explicitSettings) => {
    const nativeSessionSettings = explicitSettings ? {
      workspaceId: 'synthetic-resume-workspace', workspacePath: '/synthetic/resume', workspaceCanonicalPath: '/synthetic/resume',
      permissionPreset: 'read-only', presetSpec: { sandbox: 'read-only', approval: 'ask' },
    } : null;
    const f = await fixture({ realStoreContinuation: true, nativeSessionSettings });
    if (explicitSettings) {
      expect(await f.service.inspect({ handoffId: f.handoff.id })).toMatchObject({
        status: 'blocked', blockedReason: 'continuation-native-session-settings-reselection-required',
      });
      expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
      f.agentRegistry.liveAgents.set(sourceSessionId, { id: sourceSessionId, session: { id: sourceSessionId }, whenIdle: async () => {} });
    }
    f.store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=max_model_requests WHERE handoff_id=?').run(f.handoff.id);
    const exhausted = f.store.getNativeTextAuthorization(f.handoff.id);
    expect(exhausted.status).toBe('exhausted');
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    const withoutRenewal = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(inspected.review), confirmOriginalResultReviewed: true });
    expect(withoutRenewal.status).toBe('blocked');
    expect(f.store.db.prepare('SELECT count(*) AS count FROM workbench_owner_task_continuation_receipts').get().count).toBe(0);
    const preview = f.store.previewNativeTextAuthorization({ handoffId: f.handoff.id, provider: exhausted.provider,
      model: exhausted.model, forContinuation: true });
    const renewed = f.store.issueNativeTextAuthorization({ handoffId: f.handoff.id, authorizationId: 'owner-grant-renewed',
      expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false }), snapshotDigest: preview.snapshotDigest,
      instructionsDigest: preview.instructionsDigest, modelSelection: preview.modelSelection, provider: exhausted.provider,
      model: exhausted.model, expiresAt: Date.now() + 60_000, maxModelRequests: 3, allowArchiveExcerpts: false, forContinuation: true });
    expect(renewed.authorizationId).toBe('owner-grant-renewed');
    if (explicitSettings) expect(f.store.getManagedSessionExecutionChoice(f.handoff.id)).toMatchObject({
      nativeAuthorizationId: renewed.authorizationId, nativeSessionSettings: { ...nativeSessionSettings, nativeAuthorizationId: renewed.authorizationId },
    });
    const rechecked = await f.service.inspect({ handoffId: f.handoff.id });
    const approved = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(rechecked.review), confirmOriginalResultReviewed: true });
    expect(approved.status).toBe('approved');
    expect(f.service.getReceipt(approved.receiptId).authorizationId).toBe('owner-grant-renewed');
    if (explicitSettings) {
      f.agentRegistry.liveAgents.delete(sourceSessionId);
      expect(await f.service.continue({ receiptId: approved.receiptId })).toMatchObject({
        status: 'blocked', blockedReason: 'continuation-native-session-settings-reselection-required',
      });
      expect(f.service.getReceipt(approved.receiptId).status).toBe('approved');
      expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
    }
  });

  it('continues an unparked interrupted native task once without double counting its occupied slot', async () => {
    const f = await fixture();
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    expect(inspected.status, JSON.stringify(inspected)).toBe('reviewable');
    expect(JSON.stringify(inspected)).not.toContain('private prompt');
    expect(inspected.review.originalTurnText).toBe('private answer');
    const approved = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(inspected.review), confirmOriginalResultReviewed: true });
    expect(approved.status).toBe('approved');
    expect(approved.authorization.maxModelRequests).toBe(3);
    expect(approved.authorization.allowArchiveExcerpts).toBe(false);
    const persisted = f.store.db.prepare('SELECT * FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?').get(approved.receiptId);
    expect(JSON.stringify(persisted)).not.toContain('private answer');
    expect(JSON.stringify(persisted)).not.toContain('private prompt');
    const continued = await f.service.continue({ receiptId: approved.receiptId });
    expect(continued).toMatchObject({ status: 'started', receiptId: approved.receiptId });
    expect(f.calls).toEqual({ createCount: 1, promptCount: 1 });
    expect(f.store.getExecutionSettings()).toMatchObject({ maxConcurrent: 1, activeCount: 1 });
    expect(await f.service.continue({ receiptId: approved.receiptId })).toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-started-not-retryable' });
    expect(f.calls).toEqual({ createCount: 1, promptCount: 1 });
  });

  it('reclaims an assessed parked task slot before starting the approved continuation', async () => {
    const f = await fixture({ park: true });
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    const approved = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(inspected.review), confirmOriginalResultReviewed: true });
    expect(await f.service.continue({ receiptId: approved.receiptId })).toMatchObject({ status: 'started' });
    expect(f.store.getExecutionSlotPark(f.handoff.id)).toMatchObject({ status: 'reclaimed', version: 2 });
    expect(f.store.getExecutionSettings()).toMatchObject({ maxConcurrent: 1, activeCount: 1, parkedCount: 0 });
    expect(f.calls).toEqual({ createCount: 1, promptCount: 1 });
  });

  it('accepts a known RC5 non-completed terminal reason after Owner review', async () => {
    const events = turnEvents();
    events[3].data.reason = { kind: 'error', error: { name: 'SyntheticFailure' } };
    const f = await fixture({ events });
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    expect(inspected).toMatchObject({ status: 'reviewable', review: { terminalReason: 'error' } });
    const approved = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(inspected.review), confirmOriginalResultReviewed: true });
    expect(await f.service.continue({ receiptId: approved.receiptId })).toMatchObject({ status: 'started' });
    expect(f.calls).toEqual({ createCount: 1, promptCount: 1 });
  });

  it('reads only as far back as the target turn when older same-session history is large', async () => {
    const prefix = [];
    for (let turn = 0; turn < 1500; turn += 1) {
      const base = turn * 4 + 1;
      prefix.push(
        { type: 'turn/start', seq: base, data: { turn } },
        { type: 'user/message', seq: base + 1, data: { source: { kind: 'user', rpcId: `old-${turn}` } } },
        { type: 'assistant/message', seq: base + 2, data: { turn, message: { content: [] } } },
        { type: 'turn/end', seq: base + 3, data: { turn, reason: { kind: 'completed' } } },
      );
    }
    const firstTargetSeq = prefix.length + 1;
    const events = [
      ...prefix,
      { type: 'turn/start', seq: firstTargetSeq, data: { turn: 1500 } },
      { type: 'user/message', seq: firstTargetSeq + 1, data: { source: { kind: 'user', rpcId: sourceRequestId } } },
      { type: 'assistant/message', seq: firstTargetSeq + 2, data: { turn: 1500, message: { content: [] } } },
      { type: 'turn/end', seq: firstTargetSeq + 3, data: { turn: 1500, reason: { kind: 'completed' } } },
    ];
    const f = await fixture({ events, snapshotLimit: 2 });
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    expect(inspected).toMatchObject({ status: 'reviewable', review: { terminalTurn: '1500' } });
    expect(f.pageCalls).toBe(2);
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
  });

  it.each([
    ['missing end marker', turnEvents().slice(0, 3)],
    ['another live turn', [...turnEvents(), { type: 'turn/start', seq: 5, data: { turn: 'other-live-turn' } }]],
    ['forked request', turnEvents().map((event) => event.type === 'turn/end' ? { ...event, data: { ...event.data, reason: { kind: 'forked' } } } : event)],
  ])('blocks %s with no session creation or prompt', async (_label, events) => {
    const f = await fixture({ events });
    expect(await f.service.inspect({ handoffId: f.handoff.id })).toMatchObject({ status: 'blocked' });
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
  });

  it('reads current continuation evidence despite broken old usage, without hiding another live request', async () => {
    const f = await fixture();
    const write = f.store.db.prepare(`UPDATE workbench_handoffs SET execution_session_id=?, execution_request_id=?,
      execution_status=?, execution_model_selection_json=? WHERE id=?`);
    const seed = (goal, sessionId, requestId, status) => {
      const other = f.store.createHandoff({ requestId: randomUUID(), goal, cardId: f.handoff.cardId, agentId: f.handoff.agentId });
      write.run(sessionId, requestId, status, '{invalid', other.id);
      return other;
    };
    seed('Old request on the same session', sourceSessionId, 'old-request', 'completed');
    const other = seed('Unrelated live session', 'other-session', 'other-request', 'running');
    expect(await f.service.inspect({ handoffId: f.handoff.id })).toMatchObject({ status: 'reviewable' });
    write.run(sourceSessionId, 'other-request', 'running', null, other.id);
    expect(await f.service.inspect({ handoffId: f.handoff.id })).toMatchObject({
      status: 'blocked', blockedReason: 'task-continuation-session-has-other-live-usage',
    });
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
  });

  it('blocks a shared session with another live task usage before approval', async () => {
    const f = await fixture({ extraUsage: true });
    expect(await f.service.inspect({ handoffId: f.handoff.id })).toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-session-has-other-live-usage' });
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
  });

  it('blocks non-native execution sources without using the native session history reader', async () => {
    const f = await fixture({ executionSourceId: 'scoped-local-runner' });
    expect(await f.service.inspect({ handoffId: f.handoff.id })).toMatchObject({
      status: 'blocked', blockedReason: 'task-continuation-execution-source-unsupported',
    });
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
  });

  it('requires explicit Owner data and model authorization and rechecks checkpoint and source cursor before launch', async () => {
    const denied = await fixture({ authorizationValid: false });
    const deniedReview = await denied.service.inspect({ handoffId: denied.handoff.id });
    expect(await denied.service.approve({ handoffId: denied.handoff.id, expectedEvidence: expected(deniedReview.review), confirmOriginalResultReviewed: true }))
      .toMatchObject({ status: 'blocked', blockedReason: 'owner-grant-missing' });
    expect(denied.calls).toEqual({ createCount: 0, promptCount: 0 });

    const changed = await fixture();
    const reviewed = await changed.service.inspect({ handoffId: changed.handoff.id });
    const approved = await changed.service.approve({ handoffId: changed.handoff.id, expectedEvidence: expected(reviewed.review), confirmOriginalResultReviewed: true });
    changed.store.setCheckpointVersion(3, 'c'.repeat(64));
    expect(await changed.service.continue({ receiptId: approved.receiptId })).toMatchObject({ status: 'blocked' });
    expect(changed.calls).toEqual({ createCount: 0, promptCount: 0 });

    const changedCursor = await fixture();
    const cursorReview = await changedCursor.service.inspect({ handoffId: changedCursor.handoff.id });
    const cursorApproved = await changedCursor.service.approve({ handoffId: changedCursor.handoff.id, expectedEvidence: expected(cursorReview.review), confirmOriginalResultReviewed: true });
    changedCursor.store.setHistory([...turnEvents(), { type: 'assistant/message', seq: 5, data: { turn: 'turn-1', message: { content: [] } } }]);
    expect(await changedCursor.service.continue({ receiptId: cursorApproved.receiptId })).toMatchObject({ status: 'blocked' });
    expect(changedCursor.calls).toEqual({ createCount: 0, promptCount: 0 });
  });

  it('seals a terminally reconciled unknown attempt before a fresh Owner approval and request', async () => {
    const f = await fixture({ realStoreContinuation: true, executorThrows: true });
    const originalReview = await f.service.inspect({ handoffId: f.handoff.id });
    const originalApproval = await f.service.approve({ handoffId: f.handoff.id,
      expectedEvidence: expected(originalReview.review), confirmOriginalResultReviewed: true });
    expect(await f.service.continue({ receiptId: originalApproval.receiptId })).toMatchObject({ status: 'blocked', outcomeUnknown: true });
    const oldAttempt = f.service.getReceipt(originalApproval.receiptId);
    expect(oldAttempt.status).toBe('outcome_unknown');
    const reconciledRequestId = oldAttempt.targetRequestId;
    expect(reconciledRequestId).toBeTruthy();
    expect(reconciledRequestId).not.toBe(oldAttempt.fromRequestId);

    f.store.failHandoffExecution(f.handoff.id, 'synthetic restart; reconcile only', 'interrupted');
    f.store.setHistory(turnEvents(reconciledRequestId));
    f.contextGovernance.readResumePacket = async (handoffId, packetVersion, checkpointVersion) => {
      const current = f.store.getHandoff(handoffId);
      const binding = f.store.getAgentSessionState({ employeeId: current.agentId, taskId: handoffId }).find((item) => item.isCurrent);
      return { ...f.packet(), handoffId, packetVersion, checkpointVersion,
        executionBinding: { sessionId: current.execution.sessionId, requestId: current.execution.requestId,
          status: current.execution.status, resultDigest: null, sessionBinding: [binding] } };
    };
    const recovered = await f.service.inspect({ handoffId: f.handoff.id });
    expect(recovered).toMatchObject({ status: 'reviewable', existingReceipt: originalApproval.receiptId,
      existingReceiptStatus: 'outcome_unknown', recoveryRequired: true,
      review: { sessionId: oldAttempt.targetSessionId, requestId: reconciledRequestId } });
    const freshApproval = await f.service.approve({ handoffId: f.handoff.id,
      expectedEvidence: expected(recovered.review), confirmOriginalResultReviewed: true });
    expect(freshApproval.status).toBe('approved');
    expect(freshApproval.receiptId).not.toBe(originalApproval.receiptId);
    expect(f.service.getReceipt(originalApproval.receiptId)).toMatchObject({ status: 'outcome_unknown', supersededByReceiptId: freshApproval.receiptId });
    expect(f.service.getReceipt(freshApproval.receiptId)).toMatchObject({ status: 'approved', fromSessionId: oldAttempt.targetSessionId,
      fromRequestId: reconciledRequestId, targetRequestId: null });

    f.store.setExecutorThrows(false);
    const continued = await f.service.continue({ receiptId: freshApproval.receiptId });
    expect(continued.status).toBe('started');
    expect(f.service.getReceipt(freshApproval.receiptId).targetRequestId).not.toBe(reconciledRequestId);
    expect(f.store.db.prepare('SELECT count(*) AS count FROM workbench_owner_task_continuation_receipts WHERE handoff_id=?')
      .get(f.handoff.id).count).toBe(2);
    expect(f.calls).toEqual({ createCount: 2, promptCount: 2 });

    const databasePath = f.store.databasePath;
    f.store.close();
    const reopened = new WorkbenchStore(path.dirname(databasePath));
    stores.push(reopened);
    expect(reopened.db.prepare('SELECT status,superseded_by_receipt_id FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
      .get(originalApproval.receiptId)).toEqual({ status: 'outcome_unknown', superseded_by_receipt_id: freshApproval.receiptId });
    expect(reopened.db.prepare('SELECT status,superseded_by_receipt_id FROM workbench_owner_task_continuation_receipts WHERE receipt_id=?')
      .get(freshApproval.receiptId)).toEqual({ status: 'started', superseded_by_receipt_id: null });
  });

  it('seals an explicitly unbound unknown attempt only while the original source tuple remains current', async () => {
    const f = await fixture({ realStoreContinuation: true,
      executorLaunch: async () => { throw new Error('synthetic crash before start binding'); } });
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    const first = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(inspected.review), confirmOriginalResultReviewed: true });
    expect(await f.service.continue({ receiptId: first.receiptId })).toMatchObject({ status: 'blocked', outcomeUnknown: true });
    const oldAttempt = f.service.getReceipt(first.receiptId);
    expect(oldAttempt).toMatchObject({ status: 'outcome_unknown', targetSessionId: null, targetRequestId: null });
    const currentReview = await f.service.inspect({ handoffId: f.handoff.id });
    expect(currentReview).toMatchObject({ status: 'reviewable', existingReceiptStatus: 'outcome_unknown',
      review: { sessionId: oldAttempt.fromSessionId, requestId: oldAttempt.fromRequestId } });
    const reapproved = await f.service.approve({ handoffId: f.handoff.id,
      expectedEvidence: expected(currentReview.review), confirmOriginalResultReviewed: true });
    expect(reapproved.status).toBe('approved');
    expect(f.service.getReceipt(first.receiptId).supersededByReceiptId).toBe(reapproved.receiptId);
    expect(f.calls).toEqual({ createCount: 1, promptCount: 0 });
  });

  it.each(['launch_claimed', 'bound', 'outcome_unknown'])('reopens and seals a %s attempt before one fresh approval', async (recoverableStatus) => {
    const f = await fixture({ realStoreContinuation: true });
    const inspected = await f.service.inspect({ handoffId: f.handoff.id });
    const initial = await f.service.approve({ handoffId: f.handoff.id,
      expectedEvidence: expected(inspected.review), confirmOriginalResultReviewed: true });
    expect(initial.status).toBe('approved');
    const previous = f.service.getReceipt(initial.receiptId);

    if (recoverableStatus === 'launch_claimed') {
      f.store.db.prepare(`UPDATE workbench_owner_task_continuation_receipts SET status='launch_claimed' WHERE receipt_id=?`)
        .run(initial.receiptId);
    } else {
      const targetRequestId = `recovered-${recoverableStatus}-request`;
      f.store.db.prepare(`UPDATE workbench_owner_task_continuation_receipts SET status='launch_claimed' WHERE receipt_id=?`)
        .run(initial.receiptId);
      f.store.db.prepare(`UPDATE workbench_execution_queue SET state='claimed' WHERE handoff_id=?`).run(f.handoff.id);
      f.store.startOwnerTaskContinuation({ receiptId: initial.receiptId, handoffId: f.handoff.id,
        fromSessionId: previous.fromSessionId, fromRequestId: previous.fromRequestId,
        targetSessionId: previous.fromSessionId, targetRequestId });
      if (recoverableStatus === 'outcome_unknown') {
        f.store.db.prepare(`UPDATE workbench_owner_task_continuation_receipts SET status='outcome_unknown' WHERE receipt_id=?`)
          .run(initial.receiptId);
      }
      f.store.failHandoffExecution(f.handoff.id, 'synthetic host restart after binding', 'interrupted');
      f.store.setHistory(turnEvents(targetRequestId));
    }

    const databasePath = f.store.databasePath;
    f.store.close();
    const reopened = new WorkbenchStore(path.dirname(databasePath));
    stores.push(reopened);
    const service = createRestartedContinuationService(f, reopened);
    const recovered = await service.inspect({ handoffId: f.handoff.id });
    expect(recovered).toMatchObject({ status: 'reviewable', existingReceipt: initial.receiptId,
      existingReceiptStatus: recoverableStatus, recoveryRequired: true });
    const fresh = await service.approve({ handoffId: f.handoff.id,
      expectedEvidence: expected(recovered.review), confirmOriginalResultReviewed: true });
    expect(fresh.status).toBe('approved');
    expect(fresh.receiptId).not.toBe(initial.receiptId);

    const afterApprovalDb = reopened.db.prepare(`SELECT receipt_id,status,superseded_by_receipt_id,target_session_id,target_request_id
      FROM workbench_owner_task_continuation_receipts WHERE handoff_id=? ORDER BY created_at,receipt_id`).all(f.handoff.id);
    expect(afterApprovalDb).toHaveLength(2);
    const sealedRow = afterApprovalDb.find((row) => row.receipt_id === initial.receiptId);
    expect(sealedRow).toMatchObject({ status: recoverableStatus, superseded_by_receipt_id: fresh.receiptId });
    expect(sealedRow.target_session_id).toBe(recoverableStatus === 'launch_claimed' ? null : previous.fromSessionId);
    expect(sealedRow.target_request_id).toBe(recoverableStatus === 'launch_claimed' ? null : `recovered-${recoverableStatus}-request`);
    expect(afterApprovalDb.find((row) => row.receipt_id === fresh.receiptId)).toMatchObject({ status: 'approved',
      superseded_by_receipt_id: null });
    expect(reopened.db.prepare(`SELECT count(*) AS count FROM workbench_owner_task_continuation_receipts
      WHERE handoff_id=? AND superseded_by_receipt_id IS NULL AND status IN ('approved','launch_claimed','bound','outcome_unknown')`)
      .get(f.handoff.id).count).toBe(1);

    const secondDatabasePath = reopened.databasePath;
    reopened.close();
    const afterApproval = new WorkbenchStore(path.dirname(secondDatabasePath));
    stores.push(afterApproval);
    const postRestartService = createRestartedContinuationService(f, afterApproval);
    expect(postRestartService.getReceipt(initial.receiptId)).toMatchObject({ status: recoverableStatus,
      supersededByReceiptId: fresh.receiptId });
    expect(postRestartService.getReceipt(fresh.receiptId)).toMatchObject({ status: 'approved', supersededByReceiptId: null });

    const currentRequestId = afterApproval.getHandoff(f.handoff.id).execution.requestId;
    const unknownEvents = turnEvents(currentRequestId).map((event) => event.type === 'turn/end'
      ? { ...event, data: { ...event.data, reason: { kind: 'future-terminal' } } } : event);
    f.store.setHistory(unknownEvents);
    const unknown = await postRestartService.inspect({ handoffId: f.handoff.id });
    expect(unknown).toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-turn-end-reason-unsupported' });
    expect(await postRestartService.approve({ handoffId: f.handoff.id, expectedEvidence: expected(recovered.review),
      confirmOriginalResultReviewed: true })).toMatchObject({ status: 'blocked' });
    expect(afterApproval.db.prepare('SELECT count(*) AS count FROM workbench_owner_task_continuation_receipts WHERE handoff_id=?')
      .get(f.handoff.id).count).toBe(2);
    expect(postRestartService.getReceipt(initial.receiptId).supersededByReceiptId).toBe(fresh.receiptId);
  });

  it('lets Owner cancel an approved receipt after its grant expires and reapprove with a fresh grant', async () => {
    const f = await fixture();
    const firstReview = await f.service.inspect({ handoffId: f.handoff.id });
    const first = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(firstReview.review), confirmOriginalResultReviewed: true });
    f.store.advanceTime(61_000);
    expect(await f.service.continue({ receiptId: first.receiptId })).toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-authorization-invalid' });
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
    expect(await f.service.cancel({ receiptId: first.receiptId })).toMatchObject({ status: 'cancelled', receiptId: first.receiptId });
    f.store.renewAuthorization();
    const secondReview = await f.service.inspect({ handoffId: f.handoff.id });
    const second = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(secondReview.review), confirmOriginalResultReviewed: true });
    expect(second.status).toBe('approved');
    expect(second.authorization.authorizationId).not.toBe(first.authorization.authorizationId);
    expect(await f.service.continue({ receiptId: second.receiptId })).toMatchObject({ status: 'started' });
    expect(f.calls).toEqual({ createCount: 1, promptCount: 1 });
  });

  it('lets Owner cancel an approval whose checkpoint changed, then approve the new packet', async () => {
    const f = await fixture();
    const firstReview = await f.service.inspect({ handoffId: f.handoff.id });
    const first = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(firstReview.review), confirmOriginalResultReviewed: true });
    f.store.setCheckpointVersion(3, 'c'.repeat(64));
    expect(await f.service.continue({ receiptId: first.receiptId })).toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-evidence-changed' });
    expect(f.calls).toEqual({ createCount: 0, promptCount: 0 });
    expect(await f.service.cancel({ receiptId: first.receiptId })).toMatchObject({ status: 'cancelled' });
    const secondReview = await f.service.inspect({ handoffId: f.handoff.id });
    expect(secondReview.review.checkpointVersion).toBe(3);
    const second = await f.service.approve({ handoffId: f.handoff.id, expectedEvidence: expected(secondReview.review), confirmOriginalResultReviewed: true });
    expect(second.status).toBe('approved');
    expect(await f.service.continue({ receiptId: second.receiptId })).toMatchObject({ status: 'started' });
    expect(f.calls).toEqual({ createCount: 1, promptCount: 1 });
  });

  it('rejects a full slot without releasing another interrupted task and never retries an unknown prompt result', async () => {
    const full = await fixture({ maxConcurrent: 2 });
    const otherCard = full.store.saveCard({ title: 'Other active', projectName: 'Synthetic' });
    const otherEmployee = await full.store.createAgent({ name: 'Other employee' });
    const other = full.store.createHandoff({ requestId: randomUUID(), goal: 'Occupy slot', cardId: otherCard.id, agentId: otherEmployee.id });
    full.store.queueHandoffExecution(other.id);
    full.store.claimNextQueuedExecution('other-request', 'other-session', other.id);
    full.store.markHandoffRunning(other.id);
    full.store.setExecutionConcurrency(1);
    const review = await full.service.inspect({ handoffId: full.handoff.id });
    const approved = await full.service.approve({ handoffId: full.handoff.id, expectedEvidence: expected(review.review), confirmOriginalResultReviewed: true });
    expect(await full.service.continue({ receiptId: approved.receiptId })).toMatchObject({ status: 'blocked', blockedReason: 'execution-slot-full' });
    expect(full.calls).toEqual({ createCount: 0, promptCount: 0 });
    expect(full.store.getHandoff(other.id).execution.status).toBe('running');

    const unknown = await fixture({ executorThrows: true });
    const unknownReview = await unknown.service.inspect({ handoffId: unknown.handoff.id });
    const unknownApproved = await unknown.service.approve({ handoffId: unknown.handoff.id, expectedEvidence: expected(unknownReview.review), confirmOriginalResultReviewed: true });
    expect(await unknown.service.continue({ receiptId: unknownApproved.receiptId })).toMatchObject({ status: 'blocked', outcomeUnknown: true });
    expect(await unknown.service.continue({ receiptId: unknownApproved.receiptId })).toMatchObject({ status: 'blocked', blockedReason: 'task-continuation-outcome_unknown-not-retryable' });
    expect(unknown.calls).toEqual({ createCount: 1, promptCount: 1 });
  });
});
