import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { createContextGovernanceService } from '../src/host/context-governance.mjs';
import { SessionLifecycle } from '../src/host/session-lifecycle.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const stores = [];
const directories = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('session history Owner grant integration', () => {
  it('loads required event metadata and complete grant history with two scoped queries', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-overview-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const product = await createDesktopProduct({ store, stateDir });
    try {
      const createTask = (goal) => store.createHandoff({ requestId: randomUUID(), goal,
        cardId: 'dsh-workbench-default-card-v1-workbench', agentId: DEFAULT_CEO_AGENT_ID });
      const source = createTask('Synthetic overview task');
      const other = createTask('Synthetic other task');
      const empty = createTask('Synthetic task without events');
      const eventTime = '2026-11-20T03:00:00.000Z';
      const insertEvent = store.db.prepare(`INSERT INTO workbench_agent_session_governance_events
        (event_id,employee_id,task_id,session_id,request_id,event_type,event_seq,status,evidence_ref,created_at,updated_at)
        VALUES (?,?,?,?,?,'compaction/start',?,?,?,?,?)`);
      const putEvent = (id, task, seq, status = 'required') => {
        insertEvent.run(id, DEFAULT_CEO_AGENT_ID, task.id, task.id + '-session', task.id + '-request', seq, status, 'synthetic:evidence', eventTime, eventTime);
      };
      for (let seq = 0; seq < 40; seq += 1) putEvent('required-' + seq, source, seq);
      putEvent('resolved', source, 40, 'resolved');
      putEvent('other', other, 0);
      const insertGrant = store.db.prepare(`INSERT INTO workbench_session_history_read_grants
        (grant_id,event_id,archive_task_id,archive_employee_id,archive_session_id,target_employee_id,
          target_task_id,target_session_id,assignment_id,expires_at,revoked_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
      const activeUntil = '2027-01-01T00:00:00.000Z';
      const putGrant = (id, event, task, createdAt, expiresAt = activeUntil, revokedAt = null) => {
        insertGrant.run(id, event, 'synthetic-archive', DEFAULT_ARCHIVE_AGENT_ID, 'synthetic-archive-session',
          DEFAULT_CEO_AGENT_ID, task.id, task.id + '-session', 'synthetic-assignment', expiresAt, revokedAt, createdAt);
      };
      putGrant('expired', 'required-0', source, '2026-11-19T00:00:00.000Z', '2026-11-19T00:30:00.000Z');
      putGrant('active', 'required-0', source, eventTime);
      putGrant('revoked', 'required-0', source, eventTime, activeUntil, '2026-11-20T03:10:00.000Z');
      putGrant('resolved-grant', 'resolved', source, eventTime);
      putGrant('other-grant', 'other', other, eventTime);
      putGrant('cross-bound-grant', 'required-1', other, eventTime);

      class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
      const Remote = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
      const peer = (kind) => new Remote({ invocation: { peer: { principal: { kind } } } }, store, {}, product);
      const method = 'getSessionGovernanceOverview';
      expect(() => product.actions[method](source.id)).toThrow('owner-required');
      await expect(peer('guest').invokeProductAction({ method, args: [source.id] })).rejects.toThrow('owner-required');
      await expect(peer('owner').invokeProductAction({ method, args: [[source.id, other.id]] })).rejects.toThrow('invalid-handoff-id');
      const prepare = vi.spyOn(store.db, 'prepare');
      let overview;
      try {
        const snapshot = await peer('owner').invokeProductAction({ method, args: [source.id] });
        overview = snapshot.value;
        expect(prepare).toHaveBeenCalledTimes(2);
      } finally {
        prepare.mockRestore();
      }
      expect(overview.events).toHaveLength(40);
      expect(overview.events).toEqual(product.actions.getSessionGovernanceEvents(source.id));
      expect(Object.keys(overview.grantsByEvent)).toHaveLength(40);
      expect(overview.grantsByEvent['required-0']).toEqual(product.actions.listSessionHistoryReadGrants('required-0'));
      expect(overview.grantsByEvent['required-0'].map(({ grantId }) => grantId)).toEqual(['active', 'revoked', 'expired']);
      expect(overview.grantsByEvent['required-1']).toEqual([]);
      expect(overview.grantsByEvent).not.toHaveProperty('resolved');
      expect(overview.grantsByEvent).not.toHaveProperty('other');
      expect(await peer('owner').invokeBrowserBridge(method, [empty.id])).toEqual({ events: [], grantsByEvent: {} });
      const otherView = await peer('owner').invokeBrowserBridge(method, [other.id]);
      expect(otherView.events.map(({ eventId }) => eventId)).toEqual(['other']);
      expect(otherView.grantsByEvent.other.map(({ grantId }) => grantId)).toEqual(['other-grant']);
    } finally {
      await product.close();
    }
  });

  it('reads one target turn through the live archive Agent handle and revocable task/session grant', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-grant-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    createContextGovernanceService({ store });
    const card = store.saveCard({ title: '合成历史授权卡', projectName: '合成项目', description: '' });
    const source = store.createHandoff({ requestId: randomUUID(), goal: '合成目标任务', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID });
    const archiveTask = store.createHandoff({ requestId: randomUUID(), goal: '合成档案治理任务', cardId: card.id, agentId: DEFAULT_ARCHIVE_AGENT_ID });
    const archiveSessionId = randomUUID();
    const archiveRequestId = randomUUID();
    const targetSessionId = randomUUID();
    const targetRequestId = randomUUID();
    store.recordAgentSession({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTask.id, sessionId: archiveSessionId,
      scopeDigest: 'a'.repeat(64), modelSelection: { source: 'dsh-default' } });
    store.recordAgentSession({ employeeId: DEFAULT_CEO_AGENT_ID, taskId: source.id, sessionId: targetSessionId,
      scopeDigest: 'b'.repeat(64), modelSelection: { source: 'dsh-default' } });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
      .run(archiveSessionId, archiveRequestId, archiveTask.id);
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
      .run(targetSessionId, targetRequestId, source.id);
    const event = store.recordAgentSessionGovernanceEvent({ taskId: source.id, sessionId: targetSessionId, requestId: targetRequestId,
      eventType: 'compaction/start', eventSeq: 5 });

    const records = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: targetRequestId } } },
      { seq: 3, type: 'step/start', data: { turn: 1 } },
      { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { seq: 5, type: 'session/compaction/start', data: { taskId: source.id } },
    ];
    const sessionController = { async create() { throw new Error('unused-create'); }, async page(input) {
      expect(input.address).toEqual({ kind: 'session', sessionId: targetSessionId });
      return { records: records.filter((event) => event.seq < input.beforeSeq).map((event) => ({ event })), hasMore: false };
    } };
    const modelConfig = { provider: 'synthetic', model: 'synthetic-model', reasoningEffort: 'low', maxTokens: 2048 };
    const agent = { id: archiveSessionId, session: { id: archiveSessionId, requestHeader: () => ({ config: modelConfig }) }, ctx: null };
    let liveArchiveAgent = agent;
    const definitions = new Map();
    const makeAgentTools = (owner) => ({
      register(definition) { definitions.set(owner.id, definition); return () => definitions.delete(owner.id); },
      get(name, candidate) { const definition = definitions.get(owner.id); return candidate === owner && definition?.name === name ? definition : undefined; },
      modeFor(candidate) { return candidate === owner ? 'native' : 'none'; },
    });
    agent.ctx = { tools: makeAgentTools(agent) };
    const agentRegistry = { get: (id) => id === liveArchiveAgent.id ? liveArchiveAgent : undefined, currentInitiator: () => liveArchiveAgent,
      withInitiator: (_agent, operation) => operation() };
    let currentArchiveRequestId = archiveRequestId;
    const currentContext = ({ action }) => ({ actorId: DEFAULT_ARCHIVE_AGENT_ID, role: 'archive_governance', taskId: archiveTask.id,
      handoffId: archiveTask.id, sessionId: liveArchiveAgent.id, requestId: currentArchiveRequestId, action });
    const product = await createDesktopProduct({ store, stateDir, agentRegistry, defineTool: (definition) => definition,
      resolveCurrentAgentContext: currentContext, resolveAgentContext: currentContext });
    try {
      product.attachExecutor({ sessionLifecycle: new SessionLifecycle({ store, sessionController, agentRegistry,
        contextGovernance: product.contextGovernance, authorizeHistoryRead: (args) => product.authorizeSessionHistoryRead(args) }) });
      const archiveToolFactory = product.additionalAgentTools.at(-2);
      const dispose = archiveToolFactory.install(agent, archiveTask.id, archiveRequestId);
      const definition = definitions.get(archiveSessionId);
      const exec = { agent, name: definition.name };
      const send = async (args) => JSON.parse((await definition.execute(args, exec)).result);
      const delivery = await send({ operation: 'inbox-receive', deliveryId: randomUUID(), dedupKey: randomUUID(),
        recipientAgentId: DEFAULT_ARCHIVE_AGENT_ID, recipientTaskId: archiveTask.id,
        payload: { kind: 'archive_handoff', targetTaskId: source.id, projectName: '合成项目', summary: 'synthetic assignment', evidenceRefs: ['task:synthetic'] } });
      const claim = await send({ operation: 'inbox-claim', deliveryId: delivery.deliveryId });
      await send({ operation: 'inbox-acknowledge', deliveryId: delivery.deliveryId, claimId: claim.claimId });

      const grant = await product.invokeOwnerAction('issueSessionHistoryReadGrant', [{ eventId: event.eventId, archiveTaskId: archiveTask.id }]);
      const page = await send({ operation: 'read-session-history', eventId: event.eventId, limit: 20 });
      expect(page).toMatchObject({ status: 'read', eventId: event.eventId, sessionId: targetSessionId, grantId: grant.grantId,
        records: records.slice(0, 4), hasMore: false });
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_context_governance_history_pages WHERE event_id=?').get(event.eventId).count).toBe(1);

      const nextArchiveSessionId = randomUUID();
      currentArchiveRequestId = randomUUID();
      liveArchiveAgent = { id: nextArchiveSessionId, session: { id: nextArchiveSessionId, requestHeader: () => ({ config: modelConfig }) }, ctx: null };
      liveArchiveAgent.ctx = { tools: makeAgentTools(liveArchiveAgent) };
      store.recordAgentSession({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTask.id, sessionId: nextArchiveSessionId,
        scopeDigest: 'c'.repeat(64), modelSelection: { source: 'dsh-default' } });
      store.db.prepare('UPDATE workbench_agent_session_bindings SET session_id=?,binding_version=binding_version+1,updated_at=? WHERE employee_id=? AND task_id=?')
        .run(nextArchiveSessionId, new Date().toISOString(), DEFAULT_ARCHIVE_AGENT_ID, archiveTask.id);
      store.db.prepare('UPDATE workbench_handoffs SET execution_status=\'running\',execution_session_id=?,execution_request_id=? WHERE id=?')
        .run(nextArchiveSessionId, currentArchiveRequestId, archiveTask.id);
      const installNext = archiveToolFactory.install(liveArchiveAgent, archiveTask.id, currentArchiveRequestId);
      const rotatedDefinition = definitions.get(nextArchiveSessionId);
      const readAfterRotation = JSON.parse((await rotatedDefinition.execute({ operation: 'read-session-history', eventId: event.eventId, limit: 20 },
        { agent: liveArchiveAgent, name: rotatedDefinition.name })).result);
      expect(readAfterRotation).toMatchObject({ status: 'read', grantId: grant.grantId, sessionId: targetSessionId });
      modelConfig.model = 'changed-model';
      const changedModel = JSON.parse((await rotatedDefinition.execute({ operation: 'read-session-history', eventId: event.eventId, limit: 20 },
        { agent: liveArchiveAgent, name: rotatedDefinition.name })).result);
      expect(changedModel).toMatchObject({ status: 'blocked', blockedReason: 'session-history-content-not-authorized' });
      modelConfig.model = 'synthetic-model';

      await product.invokeOwnerAction('revokeSessionHistoryReadGrant', [{ grantId: grant.grantId }]);
      const revoked = JSON.parse((await rotatedDefinition.execute({ operation: 'read-session-history', eventId: event.eventId },
        { agent: liveArchiveAgent, name: rotatedDefinition.name })).result);
      expect(revoked).toMatchObject({ status: 'blocked', blockedReason: 'session-history-content-not-authorized' });
      installNext();
      dispose();
    } finally {
      await product.close();
    }
  });
});
