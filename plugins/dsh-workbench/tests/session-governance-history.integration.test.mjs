import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { SessionLifecycle } from '../src/host/session-lifecycle.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const stores = [];
const directories = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true });
});

describe('session governance history end-to-end', () => {
  it('recovers a three-page target turn through the real archive assignment, revocable Owner grant, assessment, and ready packet', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-recovery-'));
    directories.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const card = store.saveCard({ title: '合成历史恢复卡', projectName: '合成项目', description: '' });
    const target = store.createHandoff({ requestId: randomUUID(), goal: '合成目标任务', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID });
    const ungrantedTarget = store.createHandoff({ requestId: randomUUID(), goal: '未获正文授权的任务', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID });
    const archiveTask = store.createHandoff({ requestId: randomUUID(), goal: '合成档案治理任务', cardId: card.id, agentId: DEFAULT_ARCHIVE_AGENT_ID });
    const archiveSessionId = randomUUID();
    const archiveRequestId = randomUUID();
    const targetSessionId = randomUUID();
    const targetRequestId = randomUUID();
    const ungrantedSessionId = randomUUID();
    const ungrantedRequestId = randomUUID();
    store.recordAgentSession({ employeeId: DEFAULT_CEO_AGENT_ID, taskId: target.id, sessionId: targetSessionId,
      scopeDigest: 'b'.repeat(64), modelSelection: { source: 'dsh-default' } });
    store.recordAgentSession({ employeeId: DEFAULT_CEO_AGENT_ID, taskId: ungrantedTarget.id, sessionId: ungrantedSessionId,
      scopeDigest: 'c'.repeat(64), modelSelection: { source: 'dsh-default' } });
    for (const [taskId, sessionId, requestId] of [[target.id, targetSessionId, targetRequestId],
      [ungrantedTarget.id, ungrantedSessionId, ungrantedRequestId]]) {
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
        .run(sessionId, requestId, taskId);
    }
    let targetEvent;
    let ungrantedEvent;
    const targetRecords = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { turn: 1, source: { kind: 'user', rpcId: targetRequestId } } },
      { seq: 3, type: 'assistant/message', data: { turn: 1, content: [{ type: 'text', text: '阶段摘要 A' }] } },
      { seq: 4, type: 'step/start', data: { turn: 1 } },
      { seq: 5, type: 'assistant/message', data: { turn: 1, content: [{ type: 'text', text: '阶段证据 B' }] } },
      { seq: 6, type: 'step/complete', data: { turn: 1 } },
      { seq: 7, type: 'assistant/message', data: { turn: 1, content: [{ type: 'text', text: '阶段摘要 C' }] } },
      { seq: 8, type: 'step/start', data: { turn: 1 } },
      { seq: 9, type: 'assistant/message', data: { turn: 1, content: [{ type: 'text', text: '阶段证据 D' }] } },
      { seq: 10, type: 'step/complete', data: { turn: 1 } },
      { seq: 11, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { seq: 12, type: 'session/compaction/start', data: { taskId: target.id } },
    ];
    const recordsBySession = new Map([[targetSessionId, targetRecords], [ungrantedSessionId, targetRecords.map((item) => ({ ...item }))]]);
    const sessionController = { async create() { throw new Error('unused-create'); }, async page(input) {
      const records = recordsBySession.get(input.address.sessionId) ?? [];
      const available = records.filter((item) => item.seq < input.beforeSeq && item.seq <= input.throughSeq);
      const page = available.slice(-input.maxMessages);
      return { records: page.map((event) => ({ event })), hasMore: available.length > page.length };
    } };
    const modelConfig = { provider: 'synthetic', model: 'synthetic-model', reasoningEffort: 'low', maxTokens: 2048 };
    const archiveAgent = { id: archiveSessionId, session: { id: archiveSessionId, requestHeader: () => ({ config: modelConfig }) }, ctx: null };
    let currentAgent = archiveAgent;
    const definitions = new Map();
    const agentTools = {
      register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get(name, owner) { return owner === archiveAgent ? definitions.get(name) : undefined; },
      modeFor(owner) { return owner === archiveAgent ? 'native' : 'none'; },
    };
    archiveAgent.ctx = { tools: agentTools };
    const agentRegistry = {
      get: (id) => id === archiveSessionId ? archiveAgent : undefined,
      currentInitiator: () => currentAgent,
      async withInitiator(agent, operation) {
        const previous = currentAgent;
        currentAgent = agent;
        try { return await operation(); } finally { currentAgent = previous; }
      },
    };
    const currentContext = ({ action }) => ({ actorId: DEFAULT_ARCHIVE_AGENT_ID, role: 'archive_governance', taskId: archiveTask.id,
      handoffId: archiveTask.id, sessionId: archiveSessionId, requestId: archiveRequestId, action });
    const product = await createDesktopProduct({ store, stateDir, agentRegistry, defineTool: (definition) => definition,
      resolveNativeTaskRequest: () => true,
      getModelCatalog: async () => ({ default: { provider: 'synthetic', model: 'synthetic-model' },
        groups: [{ id: 'synthetic', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic Model' }] }] }),
      resolveCurrentAgentContext: currentContext, resolveAgentContext: currentContext });
    try {
      const nativePreview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: archiveTask.id }]);
      await product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: archiveTask.id,
        expectedPreviewDigest: nativePreview.previewDigestWithoutArchive, expiresAt: Date.now() + 60_000,
        maxModelRequests: 2, allowArchiveExcerpts: false }]);
      store.recordAgentSession({ employeeId: DEFAULT_ARCHIVE_AGENT_ID, taskId: archiveTask.id, sessionId: archiveSessionId,
        scopeDigest: 'a'.repeat(64), modelSelection: { source: 'dsh-default' } });
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
        .run(archiveSessionId, archiveRequestId, archiveTask.id);
      product.contextGovernance.saveCheckpoint({ handoffId: target.id, expectedVersion: 0, stage: 'compaction', progress: '保留压缩前阶段基线',
        blockers: ['等待档案治理检查'], nextStep: '读取本轮历史并形成恢复摘要', archiveDisposition: 'required' });
      const lifecycle = new SessionLifecycle({ store, sessionController, agentRegistry, contextGovernance: product.contextGovernance,
        authorizeHistoryRead: (args) => product.authorizeSessionHistoryRead(args) });
      product.attachExecutor({ sessionLifecycle: lifecycle });
      targetEvent = lifecycle.recordContextCompaction({ taskId: target.id, sessionId: targetSessionId, requestId: targetRequestId, eventSeq: 12 });
      ungrantedEvent = lifecycle.recordContextCompaction({ taskId: ungrantedTarget.id, sessionId: ungrantedSessionId, requestId: ungrantedRequestId, eventSeq: 12 });
      const archiveToolFactory = product.additionalAgentTools.at(-2);
      const dispose = archiveToolFactory.install(archiveAgent, archiveTask.id, archiveRequestId);
      const definition = definitions.get('workbench_archive_governance');
      const exec = { agent: archiveAgent, name: definition.name };
      const send = async (args) => JSON.parse((await definition.execute(args, exec)).result);
      const acknowledge = async (targetTaskId) => {
        const delivery = await send({ operation: 'inbox-receive', deliveryId: randomUUID(), dedupKey: randomUUID(),
          recipientAgentId: DEFAULT_ARCHIVE_AGENT_ID, recipientTaskId: archiveTask.id,
          payload: { kind: 'archive_handoff', targetTaskId, projectName: '合成项目', summary: 'synthetic governance assignment', evidenceRefs: ['task:synthetic'] } });
        const claim = await send({ operation: 'inbox-claim', deliveryId: delivery.deliveryId });
        await send({ operation: 'inbox-acknowledge', deliveryId: delivery.deliveryId, claimId: claim.claimId });
      };
      await acknowledge(target.id);
      await acknowledge(ungrantedTarget.id);
      const queue = await send({ operation: 'scan-maintenance-queue', limit: 100 });
      const checkpointItem = queue.items.find((item) => item.handoffId === target.id && item.checkpointVersion !== undefined);
      expect(checkpointItem).toMatchObject({ sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/), status: 'pending-assessment' });
      const assignedSource = await send({ operation: 'read-assigned-source', assignedSourceKind: 'checkpoint', sourceId: target.id,
        sourceDigest: checkpointItem.sourceDigest, checkpointVersion: checkpointItem.checkpointVersion });
      expect(assignedSource).toMatchObject({ sourceKind: 'checkpoint', sourceId: target.id, sourceDigest: checkpointItem.sourceDigest,
        checkpointVersion: checkpointItem.checkpointVersion, assignmentId: expect.any(String),
        summary: { progress: '保留压缩前阶段基线', nextStep: '读取本轮历史并形成恢复摘要' } });
      const ungranted = await send({ operation: 'read-session-history', eventId: ungrantedEvent.eventId, limit: 4 });
      expect(ungranted).toMatchObject({ status: 'blocked', blockedReason: 'session-history-content-not-authorized' });
      const revokedGrant = await product.invokeOwnerAction('issueSessionHistoryReadGrant', [{ eventId: targetEvent.eventId, archiveTaskId: archiveTask.id }]);
      await product.invokeOwnerAction('revokeSessionHistoryReadGrant', [{ grantId: revokedGrant.grantId }]);
      expect(await send({ operation: 'read-session-history', eventId: targetEvent.eventId, limit: 4 }))
        .toMatchObject({ status: 'blocked', blockedReason: 'session-history-content-not-authorized' });

      const grant = await product.invokeOwnerAction('issueSessionHistoryReadGrant', [{ eventId: targetEvent.eventId, archiveTaskId: archiveTask.id }]);
      const pages = [];
      let cursor;
      do {
        const page = await send({ operation: 'read-session-history', eventId: targetEvent.eventId, ...(cursor ? { cursor } : {}), limit: 4 });
        expect(page).toMatchObject({ status: 'read', eventId: targetEvent.eventId, sessionId: targetSessionId, grantId: grant.grantId });
        pages.push(page);
        cursor = page.cursor;
      } while (cursor);
      expect(pages).toHaveLength(3);
      expect(pages[2].records.some((item) => item.type === 'turn/start' && item.data.turn === 1)).toBe(true);
      const recovered = pages.flatMap((page) => page.records).sort((a, b) => a.seq - b.seq);
      expect(recovered).toEqual(targetRecords.filter((item) => item.type !== 'session/compaction/start'));
      expect(recovered.flatMap((item) => item.data?.content ?? []).map((item) => item.text).filter(Boolean))
        .toEqual(['阶段摘要 A', '阶段证据 B', '阶段摘要 C', '阶段证据 D']);
      const pageReceipts = store.db.prepare(`SELECT COUNT(*) AS count,MIN(turn_start_included) AS allPagesIncludeStart,
        SUM(turn_start_included) AS startPageCount,MIN(has_more) AS lastHasMore FROM workbench_context_governance_history_pages
        WHERE event_id=? AND archive_handoff_id=?`).get(targetEvent.eventId, archiveTask.id);
      expect(pageReceipts).toMatchObject({ count: 3, allPagesIncludeStart: 0, startPageCount: 1, lastHasMore: 0 });
      expect(targetEvent.employeeId).toBe(DEFAULT_CEO_AGENT_ID);
      expect(targetEvent.employeeId).not.toBe(targetEvent.sessionId);

      const checkpoint = product.contextGovernance.get(target.id);
      const source = product.contextGovernance.getCheckpointArchiveSource(target.id, checkpoint.version);
      const evidenceRefs = [targetEvent.evidenceRef, ...pages.map((page) => page.evidenceRef)];
      const assessment = await send({ operation: 'assess-session-event', eventId: targetEvent.eventId, targetHandoffId: target.id,
        expectedVersion: checkpoint.version, sourceDigest: source.summaryDigest, disposition: 'no-content-change',
        note: recovered.map((item) => item.data?.content?.map((part) => part.text).join('') ?? '').filter(Boolean).join('\n'), evidenceRefs });
      expect(assessment.event).toMatchObject({ status: 'resolved', assessmentId: expect.stringMatching(/^event-assess:/) });
      const ready = await product.contextGovernance.prepareRotation(target.id, checkpoint.version);
      expect(ready).toMatchObject({ status: 'ready', checkpointVersion: checkpoint.version,
        archive: { ready: true, status: 'governance_no_content_change', checkpointVersion: checkpoint.version, sourceDigest: source.summaryDigest } });
      dispose();
    } finally {
      await product.close();
    }
  });
});
