import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { SessionLifecycle } from '../src/host/session-lifecycle.mjs';
import { independentReviewPayload, loadReviewerPublicKeys } from '../src/host/review-verification.mjs';
import { DEFAULT_ARCHIVE_AGENT_ID, DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const roots = [];
const stores = [];
const REVIEW_PATH = '02-项目档案/合成Routine链/运行状态.md';
const PROOF_TEXT = '# 合成状态\n固定说明\n<!-- archive-routine:status:begin -->\nOwner核验后基线\n<!-- archive-routine:status:end -->\n结尾\n';
const ROUTINE_TEXT = '# 合成状态\n固定说明\n<!-- archive-routine:status:begin -->\n例行受限更新\n<!-- archive-routine:status:end -->\n结尾\n';

function makeRuntime() {
  const agents = new Map();
  const initiator = new AsyncLocalStorage();
  const agentRegistry = {
    get: (id) => agents.get(id),
    currentInitiator: () => initiator.getStore() ?? null,
    withInitiator: (agent, operation) => initiator.run(agent, operation),
  };
  return {
    agents, agentRegistry,
    sessionTitle: {
      titles: new WeakMap(),
      get(session) { return this.titles.get(session) ?? null; },
      rename(session, title) {
        const snapshot = { title, source: { kind: 'user' } };
        this.titles.set(session, snapshot);
        return snapshot;
      },
    },
    createAgent(sessionId) {
      const definitions = new Map();
      const session = { id: sessionId, config: { provider: 'synthetic', model: 'synthetic-model' },
        requestHeader: () => ({ config: session.config }) };
      const agent = { id: sessionId, session, whenIdle: async () => {},
        ctx: { on: () => () => {}, tools: {
          modeFor: (owner) => owner === agent ? 'native' : 'none',
          register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
          get(name, owner) { return owner === agent ? definitions.get(name) : undefined; },
        } },
      };
      agents.set(sessionId, agent);
      return agent;
    },
  };
}

function makeSessionController(runtime) {
  const sessions = new Map();
  const eventQueues = new Map();
  const waiters = new Map();
  let promptCount = 0;
  const completeTurn = (sessionId, requestId, output) => {
    const turn = `turn-${requestId}`;
    publish(sessionId, [
      { seq: 1, type: 'turn/start', data: { turn } },
      { seq: 2, type: 'user/message', data: { turn, source: { kind: 'user', rpcId: requestId } } },
      { seq: 3, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: output }] } } },
      { seq: 4, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
    ]);
  };
  const publish = (sessionId, events) => {
    const queue = eventQueues.get(sessionId) ?? [];
    queue.push(...events);
    eventQueues.set(sessionId, queue);
    waiters.get(sessionId)?.();
    waiters.delete(sessionId);
  };
  return {
    async create({ sessionId }) { runtime.createAgent(sessionId); sessions.set(sessionId, true); return { sessionId }; },
    completeTurn,
    async prompt() { promptCount += 1; return { accepted: true }; },
    get promptCount() { return promptCount; },
    async *follow({ address }, signal) {
      if (!sessions.has(address.sessionId)) throw new Error('synthetic-session-missing');
      yield { type: 'snapshot', cursor: 0, hasMore: false, records: [] };
      while (!signal.aborted) {
        const queue = eventQueues.get(address.sessionId) ?? [];
        if (queue.length) {
          yield { type: 'event', event: queue.shift() };
          continue;
        }
        await new Promise((resolve) => {
          waiters.set(address.sessionId, resolve);
          signal.addEventListener('abort', resolve, { once: true });
        });
      }
    },
    async page() { return { records: [], hasMore: false }; },
  };
}

async function waitForCompleted(store, handoffId) {
  for (let i = 0; i < 100; i += 1) {
    const handoff = store.getHandoff(handoffId);
    if (handoff?.execution.status === 'completed') return handoff;
    if (['failed', 'interrupted'].includes(handoff?.execution.status)) throw new Error(`review-execution-${handoff.execution.status}:${handoff.execution.error ?? ''}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('review-execution-timeout');
}

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe('Owner-scoped archive routine Host chain', () => {
  it('runs native dispatch, acknowledgement, independently reviewed proof, bounded routine apply and rotation through production services', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-routine-host-'));
    roots.push(root);
    const archiveRoot = path.join(root, 'archive');
    await fs.mkdir(path.dirname(path.join(archiveRoot, ...REVIEW_PATH.split('/'))), { recursive: true });
    const initialText = '# 合成状态\n固定说明\n<!-- archive-routine:status:begin -->\n初始状态\n<!-- archive-routine:status:end -->\n结尾\n';
    await fs.writeFile(path.join(archiveRoot, ...REVIEW_PATH.split('/')), initialText, 'utf8');
    const key = generateKeyPairSync('ed25519');
    const reviewerId = 'routine-independent-reviewer';
    const reviewers = loadReviewerPublicKeys(JSON.stringify([{ reviewerId,
      publicKeyPem: key.publicKey.export({ type: 'spki', format: 'pem' }) }]));
    const store = new WorkbenchStore(path.join(root, 'state'), { reviewers, syntheticExecutionIsolation: () => true });
    stores.push(store);
    ensureDefaultOrganization(store);
    const runtime = makeRuntime();
    const sessionController = makeSessionController(runtime);
    let product;
    let executor;
    const currentContext = ({ action }) => {
      const agent = runtime.agentRegistry.currentInitiator();
      const handoff = agent && store.db.prepare('SELECT id FROM workbench_handoffs WHERE execution_session_id=?').get(agent.session.id);
      const current = handoff && store.getHandoff(handoff.id);
      return current ? { actorId: current.agentId, taskId: current.id, handoffId: current.id,
        sessionId: current.execution.sessionId, requestId: current.execution.requestId, action } : null;
    };
    product = await createDesktopProduct({ store, stateDir: path.join(root, 'state'), agentRegistry: runtime.agentRegistry,
      defineTool: (definition) => definition, sessionController, sessionCwd: root,
      resolveNativeTaskRequest: () => true,
      getModelCatalog: async () => ({ default: { provider: 'synthetic', model: 'synthetic-model' },
        groups: [{ id: 'synthetic', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic Model' }] }] }),
      resolveCurrentAgentContext: (request) => executor?.resolveCurrentAgentContext(request) ?? null,
      resolveAgentContext: currentContext });
    try {
      await product.archiveWorkspace.bindArchiveLocation(archiveRoot);
      const location = await product.archiveWorkspace.getArchiveLocation();
      const project = '合成Routine链';
      const sourceCard = store.saveCard({ title: '合成Routine来源', projectName: project, description: '' });
      await product.archiveWorkspace.saveCardArchiveLink(sourceCard.id, REVIEW_PATH);
      await store.updateAgent({ id: DEFAULT_ARCHIVE_AGENT_ID, archiveGrants: [{ path: '02-项目档案/合成Routine链',
        archiveBindingId: location.bindingId, operations: ['read'] }] });
      const source = store.createHandoff({ requestId: randomUUID(), goal: '合成需要归档治理的来源', cardId: sourceCard.id, agentId: DEFAULT_CEO_AGENT_ID });
      executor = new HandoffExecutor({ store, sessionController, cwd: root, agentRegistry: runtime.agentRegistry,
        sessionTitle: runtime.sessionTitle,
        defineTool: (definition) => definition, createUserMessage: (message) => message, boundContextSummary: (summary) => summary,
        resolveExecutionModel: (...args) => product.resolveExecutionModel(...args), contextGovernance: product.contextGovernance,
        sessionLifecycle: new SessionLifecycle({ store, sessionController, agentRegistry: runtime.agentRegistry,
          contextGovernance: product.contextGovernance }), additionalAgentTools: product.additionalAgentTools,
        authorizeNativeModelRoute: product.authorizeNativeModelRoute, loadTaskMemoryForPrompt: product.loadTaskMemoryForPrompt,
        authorizeNativeToolOperation: product.authorizeNativeToolOperation, authorizeNativeTaskRequest: () => true,
        getNativeExecutionReadiness: () => ({ toolsReady: true, modelHookReady: true, nativeAuthorizationReady: true, requestIdentityReady: true }) });
      product.attachExecutor(executor);
      const authorizeNativeTask = async (handoffId, allowArchiveExcerpts = false) => {
        const preview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId }]);
        return product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId,
          expectedPreviewDigest: allowArchiveExcerpts ? preview.previewDigestWithArchive : preview.previewDigestWithoutArchive,
          expiresAt: Date.now() + 5 * 60_000, maxModelRequests: 5, allowArchiveExcerpts }]);
      };
      await authorizeNativeTask(source.id);
      await executor.start(source.id);
      const queuedAtDefault = store.createHandoff({ requestId: randomUUID(), goal: '默认并发名额边界合成检查', cardId: sourceCard.id, agentId: DEFAULT_ARCHIVE_AGENT_ID });
      await authorizeNativeTask(queuedAtDefault.id);
      await executor.start(queuedAtDefault.id);
      expect(store.getHandoff(queuedAtDefault.id).execution.status).toBe('queued');
      expect(sessionController.promptCount).toBe(1);
      await executor.cancelQueued(queuedAtDefault.id);
      await executor.setExecutionConcurrency(3);
      const sourceCheckpoint = product.contextGovernance.get(source.id);
      const checkpoint = product.contextGovernance.saveCheckpoint({ handoffId: source.id, expectedVersion: sourceCheckpoint?.version ?? 0, stage: '压缩前', progress: '已保留合成进度',
        blockers: [], nextStep: '按显式项目范围治理来源', archiveDisposition: 'required' });
      const ungranted = store.createHandoff({ requestId: randomUUID(), goal: '无Native授权的合成负例', cardId: sourceCard.id, agentId: DEFAULT_ARCHIVE_AGENT_ID });
      const revokedGrant = await authorizeNativeTask(ungranted.id);
      await product.invokeOwnerAction('revokeNativeTextAuthorization', [{ handoffId: ungranted.id, authorizationId: revokedGrant.authorizationId }]);
      await expect(executor.start(ungranted.id)).rejects.toThrow('native-text-authorization-unverified');

      const dispatch = await product.invokeOwnerAction('dispatchRequiredArchiveMaintenance', [{ projectName: project, limit: 1 }]);
      expect(dispatch).toMatchObject({ ready: true, createdCount: 1, blockedCount: 0 });
      const archiveTaskId = dispatch.items[0].assignment.archiveHandoffId;
      const archiveTask = store.getHandoff(archiveTaskId);
      await authorizeNativeTask(archiveTaskId);
      const archiveStarted = await executor.start(archiveTaskId);
      expect(archiveStarted?.execution?.status ?? archiveStarted?.status).toBe('running');
      const archiveAgent = runtime.agents.get(store.getHandoff(archiveTaskId).execution.sessionId);
      const tool = archiveAgent.ctx.tools.get('workbench_archive_governance', archiveAgent);
      const exec = { agent: archiveAgent, name: tool.name };
      expect(executor.allowsGovernanceToolExecution(exec)).toBe(true);
      const send = async (agent, definition, args) => JSON.parse((await definition.execute(args, { agent, name: definition.name })).result);
      const assignments = await send(archiveAgent, tool, { operation: 'list-maintenance-dispatch' });
      expect(assignments.items).toMatchObject([{ status: 'pending', sourceId: source.id }]);
      await send(archiveAgent, tool, { operation: 'acknowledge-maintenance-dispatch', assignmentId: assignments.items[0].assignmentId });
      const queueItem = product.contextGovernance.scanRequiredMaintenanceQueue({ projectName: project }).items
        .find((item) => item.handoffId === source.id && item.checkpointVersion === checkpoint.version);
      expect(queueItem).toMatchObject({ status: 'pending-assessment', projectName: project });

      const createProposal = (text) => send(archiveAgent, tool, { operation: 'create-maintenance-proposal', sourceKind: 'checkpoint',
        sourceId: source.id, sourceDigest: queueItem.sourceDigest, checkpointVersion: queueItem.checkpointVersion,
        relativePath: REVIEW_PATH, proposalText: text });
      const firstProposal = await createProposal(PROOF_TEXT);
      const ownerView = await product.archiveMaintenance.getOwnerView(firstProposal.id);
      expect(ownerView).toMatchObject({ status: 'proposed', currentMatchesBaseline: true, relativePath: REVIEW_PATH });
      await product.invokeOwnerAction('reviewArchiveMaintenanceByOwner', [{ id: firstProposal.id,
        proposalDigest: firstProposal.proposalDigest, decision: 'approved', note: '合成纵链首次proof批准' }]);

      const reviewer = await store.createAgent({ name: '合成独立审查员工', projectName: project, instructions: '依据工具读取的审查包形成结果。',
        archiveGrants: [{ path: '02-项目档案/合成Routine链', archiveBindingId: location.bindingId, operations: ['read'] }] });
      const requestReview = (reviewerAgentId = reviewer.id) => product.invokeOwnerAction('createArchiveMaintenanceReviewHandoff', [
        { proposalId: firstProposal.id, reviewerAgentId },
      ]);
      const oldView = await product.archiveMaintenance.getOwnerView(firstProposal.id);
      const fullHistoryReads = vi.spyOn(store, 'listHandoffs');
      const [firstReview, duplicateReview] = await Promise.all([requestReview(), requestReview()]);
      expect(firstReview.execution.status).toBe('pending');
      expect(duplicateReview.id).toBe(firstReview.id);
      store.db.prepare("UPDATE workbench_handoffs SET execution_status='failed', execution_error=? WHERE id=?")
        .run('synthetic review attempt failed', firstReview.id);
      const [reviewTask, duplicateRetry] = await Promise.all([requestReview(), requestReview()]);
      expect(reviewTask.id).not.toBe(firstReview.id);
      expect(duplicateRetry.id).toBe(reviewTask.id);
      expect(reviewTask.requestId).not.toBe(firstReview.requestId);
      expect(store.getHandoff(firstReview.id).execution).toMatchObject({ status: 'failed', error: 'synthetic review attempt failed' });
      const alternative = await store.createAgent({ name: '合成另一审核员工', projectName: project });
      const beforeStaleAssignment = store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count;
      const staleView = vi.spyOn(product.archiveMaintenance, 'getOwnerView').mockResolvedValueOnce(oldView);
      await expect(requestReview(alternative.id)).rejects.toThrow('archive-maintenance-review-assignment-changed');
      staleView.mockRestore();
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs').get().count).toBe(beforeStaleAssignment);
      expect(fullHistoryReads).not.toHaveBeenCalled();
      fullHistoryReads.mockRestore();
      await expect(product.archiveMaintenance.getOwnerView(firstProposal.id))
        .resolves.toMatchObject({ reviewAssignment: { reviewHandoffId: reviewTask.id, reviewerAgentId: reviewer.id } });
      const reviewerPreview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: reviewTask.id }]);
      await product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: reviewTask.id,
        expectedPreviewDigest: reviewerPreview.previewDigestWithArchive, expiresAt: Date.now() + 5 * 60_000,
        maxModelRequests: 3, allowArchiveExcerpts: true }]);
      await executor.start(reviewTask.id);
      const reviewerAgent = runtime.agents.get(store.getHandoff(reviewTask.id).execution.sessionId);
      const reviewerTool = reviewerAgent.ctx.tools.get('workbench_archive_governance', reviewerAgent);
      expect(executor.allowsGovernanceToolExecution({ agent: reviewerAgent, name: reviewerTool.name })).toBe(true);
      const packet = await send(reviewerAgent, reviewerTool, { operation: 'read-review-packet', proposalId: firstProposal.id });
      expect(packet).toMatchObject({ proposalId: firstProposal.id, relativePath: REVIEW_PATH, currentText: initialText });
      sessionController.completeTurn(reviewerAgent.session.id, store.getHandoff(reviewTask.id).execution.requestId,
        JSON.stringify({ version: 1, summary: JSON.stringify({ proposalId: firstProposal.id,
          proposalDigest: firstProposal.proposalDigest, decision: 'approved', notes: '已独立比对合成提案、基线与当前正文' }), metrics: [] }));
      await waitForCompleted(store, reviewTask.id);
      const reviewRequest = store.createReviewRequest({ handoffId: reviewTask.id, risk: 'ordinary',
        rationale: '合成纵链独立review接受', authorizationRef: 'synthetic-routine-chain-test' });
      const reviewInput = { reviewerId, decision: 'accept', evidence: '合成独立review任务读取了精确审查包并通过' };
      const signature = sign(null, Buffer.from(independentReviewPayload(reviewRequest, reviewInput), 'utf8'), key.privateKey).toString('base64url');
      store.submitIndependentReview({ id: reviewRequest.id, ...reviewInput, signature });
      await product.invokeOwnerAction('recordArchiveMaintenanceIndependentReview', [{ proposalId: firstProposal.id, reviewHandoffId: reviewTask.id }]);
      await product.invokeOwnerAction('applyArchiveMaintenanceProposal', [{ id: firstProposal.id, proposalDigest: firstProposal.proposalDigest, confirmed: true }]);
      expect(await fs.readFile(path.join(archiveRoot, ...REVIEW_PATH.split('/')), 'utf8')).toBe(PROOF_TEXT);
      const writtenProof = await product.archiveMaintenance.getOwnerView(firstProposal.id);
      expect(writtenProof).toMatchObject({ status: 'written', currentMatchesProposal: true });

      const policy = await product.invokeOwnerAction('issueArchiveRoutineWriterPolicy', [{ proposalId: firstProposal.id,
        sectionId: 'status', expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), maxAttempts: 2 }]);
      expect(policy).toMatchObject({ projectName: project, relativePath: REVIEW_PATH, sectionId: 'status', proofProposalId: firstProposal.id });
      const secondProposal = await createProposal(ROUTINE_TEXT);
      expect(secondProposal.status).toBe('proposed');
      const secondReviewTask = await product.invokeOwnerAction('createArchiveMaintenanceReviewHandoff', [{ proposalId: secondProposal.id, reviewerAgentId: reviewer.id }]);
      const secondReviewerPreview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: secondReviewTask.id }]);
      await product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: secondReviewTask.id,
        expectedPreviewDigest: secondReviewerPreview.previewDigestWithArchive, expiresAt: Date.now() + 5 * 60_000,
        maxModelRequests: 3, allowArchiveExcerpts: true }]);
      await executor.start(secondReviewTask.id);
      const secondReviewerAgent = runtime.agents.get(store.getHandoff(secondReviewTask.id).execution.sessionId);
      const secondReviewerTool = secondReviewerAgent.ctx.tools.get('workbench_archive_governance', secondReviewerAgent);
      const secondPacket = await send(secondReviewerAgent, secondReviewerTool, { operation: 'read-review-packet', proposalId: secondProposal.id });
      expect(secondPacket).toMatchObject({ proposalId: secondProposal.id, currentText: PROOF_TEXT, currentMatchesBaseline: true });
      sessionController.completeTurn(secondReviewerAgent.session.id, store.getHandoff(secondReviewTask.id).execution.requestId,
        JSON.stringify({ version: 1, summary: JSON.stringify({ proposalId: secondProposal.id,
          proposalDigest: secondProposal.proposalDigest, decision: 'approved', notes: '独立比对受限区块和区块外正文' }), metrics: [] }));
      await waitForCompleted(store, secondReviewTask.id);
      const secondReviewRequest = store.createReviewRequest({ handoffId: secondReviewTask.id, risk: 'ordinary',
        rationale: '第二轮合成独立review接受', authorizationRef: 'synthetic-routine-chain-test' });
      const secondReviewInput = { reviewerId, decision: 'accept', evidence: '第二轮独立review读取精确审查包并通过' };
      store.submitIndependentReview({ id: secondReviewRequest.id, ...secondReviewInput,
        signature: sign(null, Buffer.from(independentReviewPayload(secondReviewRequest, secondReviewInput), 'utf8'), key.privateKey).toString('base64url') });
      await product.invokeOwnerAction('recordArchiveMaintenanceIndependentReview', [{ proposalId: secondProposal.id, reviewHandoffId: secondReviewTask.id }]);
      expect(product.archiveMaintenance.getReviewEvidence(secondProposal.id).some((item) => item.reviewType === 'owner')).toBe(false);
      const applied = await send(archiveAgent, tool, { operation: 'apply-routine-proposal', proposalId: secondProposal.id,
        proposalDigest: secondProposal.proposalDigest, policyId: policy.policyId, attemptId: randomUUID() });
      expect(applied.status).toBe('written');
      expect(await fs.readFile(path.join(archiveRoot, ...REVIEW_PATH.split('/')), 'utf8')).toBe(ROUTINE_TEXT);
      await product.invokeOwnerAction('attachContextArchiveProposal', [{ handoffId: source.id, expectedVersion: checkpoint.version, proposalId: secondProposal.id }]);
      const ready = await product.contextGovernance.prepareRotation(source.id, checkpoint.version);
      expect(ready).toMatchObject({ status: 'ready', archive: { ready: true, status: 'written', checkpointVersion: checkpoint.version } });
      expect(await product.archiveMaintenance.verifyTransitionEvidence({ id: secondProposal.id, proposalDigest: secondProposal.proposalDigest,
        sourceId: source.id, checkpointVersion: checkpoint.version, sourceDigest: queueItem.sourceDigest })).toMatchObject({ ready: true });
    } finally {
      await executor?.dispose();
      await product.close();
    }
  }, 15000);
});
