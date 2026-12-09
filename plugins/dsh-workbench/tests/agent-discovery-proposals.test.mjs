import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createAgentDiscoveryProposals } from '../src/host/agent-discovery-proposals.mjs';
import { createPublicTopicSearchAuthorizationService } from '../src/host/public-topic-search-authorization.mjs';
import { createPublicTopicSearchRuntime, DEEPSEEK_SEARCH_API_BASE_URL, DEEPSEEK_SEARCH_API_PROVIDER_ID } from '../src/host/public-topic-search-runtime.mjs';
import { createGoalWorkflowTools } from '../src/host/goal-workflow-tools.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { normalizeTopicCandidateKey } from '../src/shared/topic-exploration.mjs';
import { ACTIVE_PROJECT_NAME, DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';
import { goalWorkflowAgentContextDigest, goalWorkflowPlanDigest } from '../src/shared/goal-workflow-plan.mjs';

const stores = [];
const dirs = [];
const products = [];
function fixture() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-discovery-'));
  dirs.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  return store;
}
function connectSyntheticSearch(store, authorization, onSearch = () => {}, includeSecondSource = false) {
  class FakeProvider {
    constructor(resolveOptions) { this.resolveOptions = resolveOptions; this.id = DEEPSEEK_SEARCH_API_PROVIDER_ID; }
    async search(request, signal) {
      const options = this.resolveOptions();
      await options.resolveApiKey();
      onSearch(request);
      if (signal.aborted) throw signal.reason;
      const host = request.query.includes('repo') ? 'github.com' : 'public.example.org';
      const sources = [{ title: `synthetic result ${request.query}`, url: `https://${host}/org/repo` }];
      if (includeSecondSource) sources.push({ title: `synthetic second result ${request.query}`, url: `https://${host}/org/second-repo` });
      return { sources };
    }
  }
  const provider = new FakeProvider(() => ({ baseURL: DEEPSEEK_SEARCH_API_BASE_URL, count: 5, resolveApiKey: async () => 'synthetic-token' }));
  store.publicTopicSearchCapability = createPublicTopicSearchRuntime({
    web: { config: { searchProvider: { get: () => DEEPSEEK_SEARCH_API_PROVIDER_ID } }, searchProviders: new Map([[DEEPSEEK_SEARCH_API_PROVIDER_ID, provider]]) },
    DeepSeekSearchApiProvider: FakeProvider,
    readOwnerApprovedScope: (selector) => authorization.readApprovedScope(selector),
  });
}
afterEach(async () => {
  for (const product of products.splice(0)) await product.close();
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Agent discovery proposals', () => {
  it('uses a metadata review container when the source parent is the screening manager', async () => {
    const store = fixture(); ensureDefaultOrganization(store);
    const manager = store.getEnabledAgentProfile(DEFAULT_CEO_AGENT_ID);
    const author = await store.createAgent({ name: 'synthetic child author', projectName: ACTIVE_PROJECT_NAME, managerId: DEFAULT_CEO_AGENT_ID });
    const reviewer = await store.createAgent({ name: 'synthetic independent reviewer', projectName: ACTIVE_PROJECT_NAME, managerId: DEFAULT_CEO_AGENT_ID });
    const card = store.saveCard({ title: 'synthetic parent-manager card', projectName: ACTIVE_PROJECT_NAME, responsibleAgentId: author.id });
    const stateDir = dirs.at(-1);
    const catalog = { default: { provider: 'synthetic-provider', model: 'synthetic-model' }, groups: [
      { id: 'synthetic-provider', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic' }] },
    ] };
    const agents = new Map();
    const product = await createDesktopProduct({ store, stateDir,
      agentRegistry: { get: (id) => agents.get(id) ?? null, currentInitiator: () => null, withInitiator: (_agent, run) => run() },
      defineTool: (definition) => definition, getModelCatalog: async () => catalog, resolveNativeTaskRequest: () => true,
      resolveAgentContext: ({ handoff }) => ({ actorId: handoff.agentId, taskId: handoff.id, handoffId: handoff.id,
        sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
        projectName: handoff.snapshot.card?.projectName ?? null, role: 'executor' }) });
    products.push(product);
    const factory = product.additionalAgentTools.find((item) => item.nativeTextAccess === true);
    const install = (handoff, label) => {
      const live = store.getHandoff(handoff.id);
      const sessionId = live.execution.sessionId ?? `${label}-session`; const requestId = live.execution.requestId ?? `${label}-request`;
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=?,execution_started_at=? WHERE id=?`)
        .run(sessionId, requestId, new Date().toISOString(), handoff.id);
      const modelSelection = { source: 'dsh-default', selection: null };
      store.recordAgentSession({ employeeId: handoff.agentId, taskId: handoff.id, handoffId: handoff.id, sessionId,
        stage: 'active', scopeDigest: createHash('sha256').update(`${handoff.id}:${requestId}`).digest('hex'), modelSelection });
      let agent;
      const definitions = new Map();
      agent = { id: sessionId, session: { id: sessionId }, ctx: { tools: {
        modeFor: () => 'native', register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
        get: (name, candidate) => candidate === agent ? definitions.get(name) : undefined,
      } } };
      agents.set(sessionId, agent);
      const dispose = factory.install(agent, handoff.id, requestId);
      return { agent, definition: definitions.get('workbench_manage_goal_workflow'), dispose, sessionId, requestId };
    };
    const root = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic manager parent workflow', cardId: card.id, agentId: manager.id });
    const rootPreview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: root.id }]);
    await product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: root.id, expectedPreviewDigest: rootPreview.previewDigestWithoutArchive,
      expiresAt: Date.now() + 10 * 60_000, maxModelRequests: 2, allowArchiveExcerpts: false }]);
    const plan = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: root.id, action: 'plan', steps: [
      { title: 'synthetic source work', acceptance: 'complete synthetic source', executionKind: 'local_text' },
      { title: 'synthetic CEO adoption slot', acceptance: 'continue only after this suggestion is claimed', executionKind: 'local_text' },
    ] }]);
    let fakeStartCount = 0;
    const dispatchedIds = [];
    product.attachExecutor({ async start(handoffId) {
      fakeStartCount++;
      dispatchedIds.push(handoffId);
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=?,execution_started_at=? WHERE id=?`)
        .run(`parent-child-${fakeStartCount}-session`, `parent-child-${fakeStartCount}-request`, new Date().toISOString(), handoffId);
      return { accepted: true, handoffId };
    } });
    const assignments = { assigneeAgentIds: Object.fromEntries(plan.steps.map((item) => [item.id, author.id])),
      reviewerAgentIds: Object.fromEntries(plan.steps.map((item) => [item.id, reviewer.id])) };
    const continuationPreview = await product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: root.id, ...assignments }]);
    await product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: root.id, ...assignments,
      expectedPreviewDigest: continuationPreview.previewDigest, expiresAt: Date.now() + 10 * 60_000, maxModelRequests: 8, maxDispatches: 4 }]);
    const rootRun = install(root, 'parent-manager');
    const step = product.goalWorkflow.get(root.id).steps[0];
    const sourceId = product.goalWorkflow.get(root.id).steps[0].childHandoffId;
    const source = store.getHandoff(sourceId);
    const authorRun = install(source, 'parent-source');
    const proposal = JSON.parse((await authorRun.definition.execute({ operation: 'submit-topic-proposal', publicTopic: 'synthetic parent-manager topic',
      rationale: 'bounded suggestion', limitations: 'synthetic evidence only', adoptionAdvice: 'consider a local trial' },
    { agent: authorRun.agent, name: authorRun.definition.name })).result);
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_completed_at=? WHERE id=?`)
      .run(JSON.stringify({ summary: 'PRIVATE_SENTINEL source result', evidence: ['synthetic'] }), new Date().toISOString(), sourceId);
    product.goalWorkflow.captureCompletedChild(root.id, step.id, sourceId, 'synthetic-continuation-grant');
    const before = product.goalWorkflow.get(root.id);
    const screened = JSON.parse((await rootRun.definition.execute({ operation: 'screen-discovery-subject', subjectId: proposal.proposalId,
      reviewerAgentId: reviewer.id }, { agent: rootRun.agent, name: rootRun.definition.name })).result);
    expect(screened.status).toBe('review_assigned');
    expect(screened.reviewHandoffId).not.toBe(root.id);
    expect(store.getHandoff(screened.reviewHandoffId)).toMatchObject({ agentId: reviewer.id, execution: { status: 'pending' } });
    expect(store.getNativeTextAuthorization(screened.reviewHandoffId)).toBeNull();
    expect(product.goalWorkflow.get(root.id)).toEqual(before);
    const sourceScopeRow = store.db.prepare(`SELECT source_handoff_id AS sourceHandoffId,manager_handoff_id AS managerHandoffId
      FROM workbench_agent_discovery_review_subjects WHERE subject_id=?`).get(proposal.proposalId);
    const projectedSourceIds = store.db.prepare(`SELECT DISTINCT source_handoff_id AS sourceHandoffId
      FROM workbench_agent_discovery_review_subjects WHERE manager_handoff_id IN (?,?) OR review_handoff_id IN (?,?)
        OR review_root_handoff_id IN (?,?) OR adoption_handoff_id IN (?,?) OR EXISTS (
          SELECT 1 FROM workbench_goal_workflows w,json_each(w.workflow_json,'$.steps') step
          WHERE w.handoff_id=? AND (json_extract(step.value,'$.childHandoffId')=workbench_agent_discovery_review_subjects.source_handoff_id
            OR EXISTS (SELECT 1 FROM json_each(step.value,'$.attempts') attempt
              WHERE json_extract(attempt.value,'$.childHandoffId')=workbench_agent_discovery_review_subjects.source_handoff_id))
        )`).all(root.id, root.id, root.id, root.id, root.id, root.id, root.id, root.id, root.id).map((row) => row.sourceHandoffId);
    const managerRootRead = JSON.parse((await rootRun.definition.execute({ operation: 'read', handoffId: root.id },
      { agent: rootRun.agent, name: rootRun.definition.name })).result);
    expect(JSON.stringify(managerRootRead), JSON.stringify({ rootId: root.id, sourceId: source.id, sourceScopeRow,
      projectedSourceIds, stepRefs: before.steps.map((item) => ({ childHandoffId: item.childHandoffId,
        result: item.result, attempts: item.attempts.map((attempt) => ({ childHandoffId: attempt.childHandoffId, result: attempt.result })) })) }))
      .not.toContain('PRIVATE_SENTINEL');
    const reviewRootId = store.db.prepare('SELECT review_root_handoff_id AS id FROM workbench_agent_discovery_review_subjects WHERE subject_id=?')
      .get(proposal.proposalId).id;
    expect(reviewRootId).not.toBe(root.id);
    const container = store.getHandoff(reviewRootId);
    expect(container).toMatchObject({ agentId: manager.id, execution: { status: 'pending' } });
    expect(store.getNativeTextAuthorization(container.id)).toBeNull();
    expect(product.goalWorkflow.get(container.id).steps).toHaveLength(1);
    expect(product.goalWorkflow.getReviewAssignment(screened.reviewHandoffId)).toMatchObject({ current: true, reviewerAgentId: reviewer.id });
    expect(JSON.stringify(product.goalWorkflow.get(root.id))).toContain('PRIVATE_SENTINEL');
    const reviewTask = store.getHandoff(screened.reviewHandoffId);
    const reviewPreview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: reviewTask.id }]);
    await product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: reviewTask.id,
      expectedPreviewDigest: reviewPreview.previewDigestWithoutArchive, expiresAt: Date.now() + 10 * 60_000,
      maxModelRequests: 2, allowArchiveExcerpts: false }]);
    const reviewerRun = install(reviewTask, 'parent-reviewer');
    const reviewResult = { subjectId: proposal.proposalId, packetDigest: screened.packetDigest,
      decision: 'accept', note: 'synthetic independent review accepted this bounded suggestion' };
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_completed_at=? WHERE id=?`)
      .run(JSON.stringify({ summary: JSON.stringify(reviewResult), evidence: ['synthetic reviewer evidence'] }), new Date().toISOString(), reviewTask.id);
    await product.onHandoffTerminal(reviewTask.id);
    const ceoLink = store.db.prepare('SELECT handoff_id AS handoffId FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=?')
      .get(proposal.proposalId);
    expect(ceoLink.handoffId).toBe(root.id);
    expect(product.goalWorkflow.get(root.id).steps[1].status).toBe('planned');
    expect(product.goalWorkflow.get(root.id).steps[1].childHandoffId).toBeFalsy();
    expect(product.goalWorkflowContinuation.get(root.id).status).toBe('active');
    // The metadata reviewer was installed synthetically above, not dispatched by the executor.
    expect(dispatchedIds).toEqual([sourceId]);
    const ceoInbox = JSON.parse((await rootRun.definition.execute({ operation: 'read-discovery-subject' },
      { agent: rootRun.agent, name: rootRun.definition.name })).result);
    expect(ceoInbox.items.map((item) => item.subjectId)).toContain(proposal.proposalId);
    const pendingDecision = JSON.parse((await rootRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: proposal.proposalId,
      adoptionStepId: 'outside-business-step', agentId: author.id },
    { agent: rootRun.agent, name: rootRun.definition.name })).result);
    expect(pendingDecision.status).toBe('pending_user');
    const request = store.listReviewRequests().find((item) => item.id === pendingDecision.reviewRequestId);
    const ownerDecision = store.decideReviewRequest({ id: request.id, decision: 'accept',
      reason: 'synthetic result accepted; CEO will select the already authorized local step' });
    expect(ownerDecision.status).toBe('accepted');
    const requestDigest = store.db.prepare('SELECT result_digest AS resultDigest FROM workbench_review_requests WHERE id=?').get(request.id).resultDigest;
    store.db.prepare('UPDATE workbench_review_requests SET result_digest=? WHERE id=?').run('f'.repeat(64), request.id);
    await expect(rootRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: proposal.proposalId,
      adoptionStepId: plan.steps[1].id, agentId: author.id }, { agent: rootRun.agent, name: rootRun.definition.name }))
      .rejects.toThrow('agent-discovery-owner-decision-stale');
    store.db.prepare('UPDATE workbench_review_requests SET result_digest=? WHERE id=?').run(requestDigest, request.id);
    const requestAfterRestore = store.listReviewRequests().find((item) => item.id === request.id);
    expect(requestAfterRestore).toMatchObject({ status: 'accepted', decidedBy: 'owner', handoffId: reviewTask.id, sessionId: reviewerRun.sessionId });
    expect(() => store.assertReviewResultCurrent(requestAfterRestore)).not.toThrow();
    await expect(rootRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: proposal.proposalId,
      adoptionStepId: 'outside-business-step', agentId: author.id }, { agent: rootRun.agent, name: rootRun.definition.name }))
      .rejects.toThrow('agent-discovery-owner-decision-does-not-authorize-action');
    const dispatchesBeforeAcceptedRetry = product.goalWorkflowContinuation.get(root.id).dispatches;
    const retries = await Promise.allSettled([1, 2].map(() => rootRun.definition.execute({ operation: 'adopt-discovery-subject',
      subjectId: proposal.proposalId, adoptionStepId: plan.steps[1].id, agentId: author.id },
    { agent: rootRun.agent, name: rootRun.definition.name })));
    const adopted = JSON.parse(retries.find((item) => item.status === 'fulfilled')?.value.result ?? 'null');
    expect(adopted).toMatchObject({ subjectId: proposal.proposalId, status: 'adopted_pending', handoffId: expect.any(String) });
    expect(store.db.prepare(`SELECT COUNT(*) AS count FROM workbench_goal_workflow_continuation_tasks
      WHERE root_handoff_id=? AND step_id=? AND role='executor'`).get(root.id, plan.steps[1].id).count).toBe(1);
    expect(product.goalWorkflowContinuation.get(root.id).dispatches).toBe(dispatchesBeforeAcceptedRetry + 1);
    expect(store.listReviewRequests()).toHaveLength(1);
    const activated = JSON.parse((await rootRun.definition.execute({ operation: 'activate-discovery-adoption', subjectId: proposal.proposalId },
      { agent: rootRun.agent, name: rootRun.definition.name })).result);
    expect(activated).toMatchObject({ subjectId: proposal.proposalId, status: 'started', adoptionHandoffId: adopted.handoffId });
    expect(product.goalWorkflow.get(root.id).steps[1]).toMatchObject({ status: 'dispatched', childHandoffId: adopted.handoffId });
    expect(dispatchedIds).toEqual([sourceId, adopted.handoffId]);
    const workerTask = store.getHandoff(adopted.handoffId);
    const workerRun = install(workerTask, 'accepted-discovery-worker');
    const workerList = JSON.parse((await workerRun.definition.execute({ operation: 'read-discovery-subject' },
      { agent: workerRun.agent, name: workerRun.definition.name })).result);
    expect(workerList.items.map((item) => item.subjectId)).toEqual([proposal.proposalId]);
    const workerPacket = JSON.parse((await workerRun.definition.execute({ operation: 'read-discovery-subject', subjectId: workerList.items[0].subjectId },
      { agent: workerRun.agent, name: workerRun.definition.name })).result);
    expect(workerPacket.packet.proposal.publicTopic).toBe('synthetic parent-manager topic');
    workerRun.dispose();
    reviewerRun.dispose();
    authorRun.dispose(); rootRun.dispose();
  });

  it('redacts a discovery source result from a real collection tool return without changing the Owner workflow record', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-discovery-collect-projection-'));
    dirs.push(stateDir);
    const store = new WorkbenchStore(stateDir); stores.push(store); ensureDefaultOrganization(store);
    const manager = await store.createAgent({ name: 'synthetic collection manager', projectName: ACTIVE_PROJECT_NAME, managerId: DEFAULT_CEO_AGENT_ID });
    const author = await store.createAgent({ name: 'synthetic collection author', projectName: ACTIVE_PROJECT_NAME, managerId: manager.id });
    const card = store.saveCard({ title: 'synthetic collection card', projectName: ACTIVE_PROJECT_NAME, responsibleAgentId: author.id });
    const catalog = { default: { provider: 'synthetic-provider', model: 'synthetic-model' }, groups: [
      { id: 'synthetic-provider', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic' }] },
    ] };
    const agents = new Map();
    const product = await createDesktopProduct({ store, stateDir, agentRegistry: { get: (id) => agents.get(id) ?? null,
      currentInitiator: () => null, withInitiator: (_agent, run) => run() }, defineTool: (definition) => definition,
      getModelCatalog: async () => catalog, resolveNativeTaskRequest: () => true,
      resolveAgentContext: ({ action, handoff }) => {
        if (action !== 'collect-results') return null;
        const assignment = store.db.prepare('SELECT * FROM workbench_goal_workflow_collections WHERE task_handoff_id=?').get(handoff.id);
        return assignment ? { actorId: DEFAULT_CEO_AGENT_ID, sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
          taskId: handoff.id, handoffId: handoff.id, role: 'ceo', projectName: ACTIVE_PROJECT_NAME,
          parentHandoffId: assignment.root_handoff_id, stepId: assignment.step_id, attempt: assignment.attempt, resultDigest: assignment.result_digest } : null;
      } });
    products.push(product);
    const factory = product.additionalAgentTools.find((item) => item.nativeTextAccess === true);
    const installFor = (handoff, label, selectedFactory = factory) => {
      const sessionId = `${label}-session`; const requestId = `${label}-request`;
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=?,execution_started_at=? WHERE id=?`)
        .run(sessionId, requestId, new Date().toISOString(), handoff.id);
      const definitions = new Map();
      const agent = { id: sessionId, session: { id: sessionId }, ctx: { tools: {
        modeFor: () => 'native', register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
        get: (name, candidate) => candidate === agent ? definitions.get(name) : undefined,
      } } };
      agents.set(sessionId, agent);
      const current = store.getHandoff(handoff.id); const dispose = selectedFactory.install(agent, current.id, requestId);
      return { agent, current, definition: definitions.get('workbench_manage_goal_workflow'), dispose };
    };
    const root = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic collection workflow', cardId: card.id, agentId: manager.id });
    const step = product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: root.id, action: 'plan', steps: [
      { title: 'synthetic source step', acceptance: 'complete the synthetic source work', executionKind: 'local_text', assigneeId: author.id },
    ] }]).steps[0];
    product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: root.id, action: 'dispatch', stepId: step.id, agentId: author.id }]);
    const sourceId = product.goalWorkflow.get(root.id).steps[0].childHandoffId;
    const source = store.getHandoff(sourceId);
    const authorRun = installFor(source, 'collect-author');
    const submitted = JSON.parse((await authorRun.definition.execute({ operation: 'submit-topic-proposal', publicTopic: 'synthetic collection topic',
      rationale: 'safe public proposal', limitations: 'source result remains private', adoptionAdvice: 'review the bounded suggestion' },
    { agent: authorRun.agent, name: authorRun.definition.name })).result);
    expect(submitted.status).toBe('submitted_for_review');
    authorRun.dispose();
    const sourceRequest = store.getHandoff(sourceId).execution.requestId;
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_completed_at=? WHERE id=?`)
      .run(JSON.stringify({ summary: 'PRIVATE_SENTINEL actual source result', evidence: ['synthetic'] }), new Date().toISOString(), sourceId);
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=?,execution_completed_at=? WHERE id=?`)
      .run(JSON.stringify({ summary: 'synthetic parent complete', evidence: [] }), new Date().toISOString(), root.id);
    const collectionTask = product.invokeOwnerAction('createGoalWorkflowCollectionHandoff', [{ handoffId: root.id, stepId: step.id }]);
    const preview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId: collectionTask.id }]);
    await product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId: collectionTask.id,
      expectedPreviewDigest: preview.previewDigestWithoutArchive, expiresAt: Date.now() + 10 * 60_000,
      maxModelRequests: 3, allowArchiveExcerpts: false }]);
    const collectionToolFactory = createGoalWorkflowTools({ store, goalWorkflow: product.goalWorkflow,
      agentRegistry: { get: (id) => agents.get(id) ?? null }, defineTool: (definition) => definition,
      authorizeToolOperation: async () => true });
    const collectorRun = installFor(collectionTask, 'collect-ceo', collectionToolFactory);
    const collected = JSON.parse((await collectorRun.definition.execute({ operation: 'collect-results', handoffId: root.id, stepId: step.id },
      { agent: collectorRun.agent, name: collectorRun.definition.name })).result);
    expect(JSON.stringify(collected)).not.toContain('PRIVATE_SENTINEL');
    expect(store.getHandoff(sourceId).execution.requestId).toBe(sourceRequest);
    expect(JSON.stringify(product.goalWorkflow.get(root.id))).toContain('PRIVATE_SENTINEL');
    collectorRun.dispose();
  });

  it('wires the proposal tool and Owner actions through the production DesktopProduct factory without model or provider calls', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-discovery-product-'));
    dirs.push(stateDir);
    const store = new WorkbenchStore(stateDir);
    stores.push(store);
    ensureDefaultOrganization(store);
    const agentProfile = await store.createAgent({ name: 'synthetic Agent', description: '', deliverables: '', color: '#123456', instructions: '', managerId: null });
    const card = store.saveCard({ title: 'synthetic product card', projectName: 'synthetic project', responsibleAgentId: agentProfile.id });
    const requestId = randomUUID(); const sessionId = 'product-synthetic-session';
    const handoff = store.createHandoff({ requestId, goal: 'PRIVATE task prompt', cardId: card.id, agentId: agentProfile.id });
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`).run(sessionId, requestId, handoff.id);
    const definitions = new Map();
    let agent;
    agent = { id: sessionId, session: { id: sessionId }, ctx: { tools: {
      modeFor: () => 'native', register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get: (name, candidate) => candidate === agent ? definitions.get(name) : undefined,
    } } };
    const registry = { get: (id) => id === sessionId ? agent : null, currentInitiator: () => agent, withInitiator: (_agent, operation) => operation() };
    const product = await createDesktopProduct({ store, stateDir, agentRegistry: registry, defineTool: (definition) => definition });
    products.push(product);
    const toolFactory = product.additionalAgentTools.find((item) => item.nativeTextAccess === true);
    expect(toolFactory).toBeTruthy();
    const dispose = toolFactory.install(agent, handoff.id, requestId);
    const definition = definitions.get('workbench_manage_goal_workflow');
    const output = JSON.parse((await definition.execute({ operation: 'submit-topic-proposal', publicTopic: 'product synthetic topic',
      rationale: 'pending proposal', limitations: 'no lookup', adoptionAdvice: 'owner review' }, { agent, name: definition.name })).result);
    expect(output).toMatchObject({ status: 'submitted_for_review', modelAuthorizationStatus: 'pending', dataAccessStatus: 'pending' });
    const ownerRows = product.invokeOwnerAction('listAgentDiscoveryProposals', []);
    expect(ownerRows).toMatchObject([{ proposalId: output.proposalId, publicTopic: 'product synthetic topic', status: 'submitted_for_review' }]);
    expect(store.hasPublicTopicSearchCapability()).toBe(false);
    dispose();
  });

  it('screens, reviews, and reserves CEO adoption through registered Host tools using only frozen proposal evidence', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-discovery-review-chain-'));
    dirs.push(stateDir);
    const store = new WorkbenchStore(stateDir); stores.push(store); ensureDefaultOrganization(store);
    const manager = await store.createAgent({ name: 'synthetic manager', projectName: ACTIVE_PROJECT_NAME, managerId: DEFAULT_CEO_AGENT_ID });
    const author = await store.createAgent({ name: 'synthetic author', projectName: ACTIVE_PROJECT_NAME, managerId: manager.id });
    const reviewer = await store.createAgent({ name: 'synthetic reviewer', projectName: ACTIVE_PROJECT_NAME, managerId: DEFAULT_CEO_AGENT_ID });
    const outsider = await store.createAgent({ name: 'synthetic unrelated reader', projectName: ACTIVE_PROJECT_NAME });
    const card = store.saveCard({ title: 'synthetic review card', projectName: ACTIVE_PROJECT_NAME, responsibleAgentId: author.id });
    const catalog = { default: { provider: 'synthetic-provider', model: 'synthetic-model' }, groups: [
      { id: 'synthetic-provider', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic' }] },
    ] };
    let onCatalogRead = null;
    const agents = new Map();
    const registry = { get: (id) => agents.get(id) ?? null, currentInitiator: () => null, withInitiator: (_agent, operation) => operation() };
    const product = await createDesktopProduct({ store, stateDir, agentRegistry: registry, defineTool: (definition) => definition,
      getModelCatalog: async () => { const action = onCatalogRead; onCatalogRead = null; action?.(); return catalog; }, resolveNativeTaskRequest: () => true,
      resolveAgentContext: ({ handoff }) => ({ actorId: handoff.agentId, taskId: handoff.id, handoffId: handoff.id,
        sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
        projectName: handoff.snapshot.card?.projectName ?? null, role: 'executor' }) });
    products.push(product);
    const factory = product.additionalAgentTools.find((item) => item.nativeTextAccess === true);
    const archiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-discovery-synthetic-archive-'));
    dirs.push(archiveRoot);
    const archivePath = '02-项目档案/合成项目/仅用于测试.md';
    fs.mkdirSync(path.join(archiveRoot, '02-项目档案', '合成项目'), { recursive: true });
    fs.writeFileSync(path.join(archiveRoot, ...archivePath.split('/')), 'synthetic archive metadata scope test', 'utf8');
    await product.archiveWorkspace.bindArchiveLocation(archiveRoot);
    const archiveBinding = await product.archiveWorkspace.getArchiveLocation();
    expect(archiveBinding.identityValid).toBe(true);
    await product.archiveWorkspace.saveCardArchiveLink(card.id, archivePath);
    await store.updateAgent({ id: author.id, name: 'synthetic author', projectName: ACTIVE_PROJECT_NAME,
      archiveGrants: [{ path: '02-项目档案/合成项目', archiveBindingId: archiveBinding.bindingId, operations: ['read'] }] });
    const activate = (handoff, label) => {
      const sessionId = `${label}-session`; const requestId = `${label}-request`;
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=?,execution_started_at=? WHERE id=?`)
        .run(sessionId, requestId, new Date().toISOString(), handoff.id);
      let agent;
      const definitions = new Map();
      agent = { id: sessionId, session: { id: sessionId }, ctx: { tools: {
        modeFor: () => 'native', register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
        get: (name, candidate) => candidate === agent ? definitions.get(name) : undefined,
      } } };
      agents.set(sessionId, agent);
      const current = store.getHandoff(handoff.id);
      const dispose = factory.install(agent, current.id, requestId);
      return { agent, current, definition: definitions.get('workbench_manage_goal_workflow'), dispose };
    };
    const grantNative = async (handoffId, allowArchiveExcerpts = false) => {
      const preview = await product.invokeOwnerAction('getNativeTextAuthorizationPreview', [{ handoffId }]);
      return product.invokeOwnerAction('issueNativeTextAuthorization', [{ handoffId,
        expiresAt: Date.now() + 10 * 60_000, maxModelRequests: 8, allowArchiveExcerpts,
        expectedPreviewDigest: allowArchiveExcerpts ? preview.previewDigestWithArchive : preview.previewDigestWithoutArchive }]);
    };
    const activateCompleted = (handoff, label, result) => {
      const sessionId = `${label}-session`; const requestId = `${label}-request`;
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_session_id=?,execution_request_id=?,
        execution_result_json=?,execution_completed_at=? WHERE id=?`).run(sessionId, requestId, JSON.stringify(result), new Date().toISOString(), handoff.id);
    };

    store.db.prepare(`INSERT INTO workbench_preview_douyin_accounts
      (account_identity,card_id,reader_scope,tracking_enabled,last_status,updated_at) VALUES (?,?,'card',0,'account_ready',?)`)
      .run('synthetic-review-account', card.id, new Date().toISOString());
    store.db.prepare(`INSERT INTO workbench_preview_douyin_snapshots
      (snapshot_id,account_identity,observed_at,audience_period,works_coverage,audience_json,works_json,quality,created_at)
      VALUES (?,?,?,'all_time','complete','{}',?,'complete',?)`)
      .run('synthetic-review-snapshot', 'synthetic-review-account', '2026-11-14T00:00:00.000Z',
        JSON.stringify([{ workId: 'synthetic-work', title: 'synthetic published work', visibility: 'published', releaseDate: '2026-11-14' }]), new Date().toISOString());
    const source = store.createHandoff({ requestId: randomUUID(), goal: 'private source prompt', cardId: card.id, agentId: author.id });
    await grantNative(source.id, true);
    expect(store.getNativeTextAuthorization(source.id).allowArchiveExcerpts).toBe(true);
    const authorRun = activate(source, 'source');
    const dataPreview = await product.invokeOwnerAction('previewAgentDiscoveryContext', [{ handoffId: source.id }]);
    expect(dataPreview).toMatchObject({ accountIdentity: 'synthetic-review-account', snapshotId: 'synthetic-review-snapshot',
      archivePathReferences: [archivePath] });
    await product.invokeOwnerAction('approveAgentDiscoveryContext', [{ handoffId: source.id,
      expectedContextDigest: dataPreview.contextDigest, acknowledgeScope: true, ttlMinutes: 20 }]);
    const proposal = JSON.parse((await authorRun.definition.execute({ operation: 'submit-topic-proposal', publicTopic: 'synthetic review topic',
      rationale: 'a concrete topic suggestion', limitations: 'needs evidence review', adoptionAdvice: 'consider a small test' },
    { agent: authorRun.agent, name: authorRun.definition.name })).result);
    expect(proposal).toMatchObject({ status: 'submitted_for_review', supervisor: { status: 'awaiting_supervisor', managerAgentId: manager.id } });
    const preview = await product.invokeOwnerAction('previewPublicTopicSearchAuthorization', [{ topic: 'synthetic review topic',
      allowedHosts: ['public.example.org'], ttlMinutes: 20 }]);
    const searchApproval = await product.invokeOwnerAction('issuePublicTopicSearchAuthorization', [{ expectedPreviewDigest: preview.previewDigest,
      syntheticInputConfirmed: true, allowNetwork: true, acknowledgePossibleFees: true }]);
    let fakeProviderCalls = 0;
    connectSyntheticSearch(store, { readApprovedScope: (selector) => product.readApprovedPublicTopicSearchScope(selector) }, () => { fakeProviderCalls++; }, true);
    product.invokeOwnerAction('bindAgentDiscoveryProposalSearchApproval', [{ proposalId: proposal.proposalId, approvalId: searchApproval.approvalId }]);
    const searchResult = await product.invokeOwnerAction('searchAgentDiscoveryProposalOnce', [{ proposalId: proposal.proposalId }]);
    const secondRecommendation = JSON.parse((await authorRun.definition.execute({ operation: 'submit-discovery-recommendation', proposalId: proposal.proposalId,
      candidateId: searchResult.results.retrievals[0].candidateId, rationale: '这一具体候选与目标受众匹配。',
      limitations: '来源仅说明项目主页，未验证维护活跃度。', adoptionAdvice: '先人工评估是否可借鉴。' },
    { agent: authorRun.agent, name: authorRun.definition.name })).result);
    expect(secondRecommendation.supervisor.managerHandoffId).toBe(proposal.supervisor.managerHandoffId);
    const exhaustedRecommendation = JSON.parse((await authorRun.definition.execute({ operation: 'submit-discovery-recommendation', proposalId: proposal.proposalId,
      candidateId: searchResult.results.retrievals[1].candidateId, rationale: '第二个具体项目可能适配内部流程。',
      limitations: '尚未检查维护状态和许可细节。', adoptionAdvice: '先人工核对许可后再讨论。' },
    { agent: authorRun.agent, name: authorRun.definition.name })).result);
    expect(exhaustedRecommendation.supervisor.managerHandoffId).toBe(proposal.supervisor.managerHandoffId);
    const reworkProposal = JSON.parse((await authorRun.definition.execute({ operation: 'submit-topic-proposal', publicTopic: 'synthetic rework topic',
      rationale: 'a proposal that will receive bounded rework feedback', limitations: 'synthetic only', adoptionAdvice: 'revise after review' },
    { agent: authorRun.agent, name: authorRun.definition.name })).result);
    expect(reworkProposal.supervisor.managerHandoffId).toBe(proposal.supervisor.managerHandoffId);
    const thirdProposal = JSON.parse((await authorRun.definition.execute({ operation: 'submit-topic-proposal', publicTopic: 'synthetic third same-source topic',
      rationale: 'a third independent suggestion from the same completed source task', limitations: 'synthetic only', adoptionAdvice: 'consider a bounded local step' },
    { agent: authorRun.agent, name: authorRun.definition.name })).result);
    expect(thirdProposal.supervisor.managerHandoffId).toBe(proposal.supervisor.managerHandoffId);
    activateCompleted(source, 'source', { summary: 'PRIVATE_SENTINEL source output', evidence: ['synthetic source evidence'] });
    authorRun.dispose();

    const subjectId = proposal.proposalId;
    const frozenResult = store.db.prepare('SELECT result_json FROM workbench_agent_discovery_proposals WHERE proposal_id=?').get(subjectId).result_json;
    const originalRationale = store.db.prepare('SELECT rationale FROM workbench_agent_discovery_proposals WHERE proposal_id=?').get(subjectId).rationale;
    const outsiderTask = store.createHandoff({ requestId: randomUUID(), goal: 'unrelated reader task', cardId: card.id, agentId: outsider.id });
    await grantNative(outsiderTask.id); const outsiderRun = activate(outsiderTask, 'outsider');
    await expect(outsiderRun.definition.execute({ operation: 'read-discovery-subject', subjectId },
      { agent: outsiderRun.agent, name: outsiderRun.definition.name })).rejects.toThrow('agent-discovery-subject-reader-scope-required');
    outsiderRun.dispose();
    store.db.prepare('UPDATE workbench_agent_discovery_proposals SET rationale=?,result_json=? WHERE proposal_id=?')
      .run(originalRationale, frozenResult, subjectId);
    const managerTask = store.getHandoff(proposal.supervisor.managerHandoffId);
    await grantNative(managerTask.id); const managerRun = activate(managerTask, 'manager');
    store.db.prepare('UPDATE workbench_agent_discovery_proposals SET rationale=? WHERE proposal_id=?').run('tampered after submission', subjectId);
    await expect(managerRun.definition.execute({ operation: 'read-discovery-subject', subjectId },
      { agent: managerRun.agent, name: managerRun.definition.name })).rejects.toThrow('agent-discovery-submitted-content-changed');
    store.db.prepare('UPDATE workbench_agent_discovery_proposals SET rationale=?,result_json=? WHERE proposal_id=?')
      .run(originalRationale, frozenResult, subjectId);
    const changedReceipt = JSON.parse(frozenResult);
    changedReceipt.receipt.retrievals[0].title = 'synthetic tampered source title';
    store.db.prepare('UPDATE workbench_agent_discovery_proposals SET result_json=? WHERE proposal_id=?').run(JSON.stringify(changedReceipt), subjectId);
    await expect(managerRun.definition.execute({ operation: 'read-discovery-subject', subjectId },
      { agent: managerRun.agent, name: managerRun.definition.name })).rejects.toThrow('agent-discovery-retrieval-receipt-changed');
    store.db.prepare('UPDATE workbench_agent_discovery_proposals SET result_json=? WHERE proposal_id=?').run(frozenResult, subjectId);
    const managerPacket = JSON.parse((await managerRun.definition.execute({ operation: 'read-discovery-subject', subjectId },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    expect(managerPacket.packet.proposal).toMatchObject({ publicTopic: 'synthetic review topic', rationale: 'a concrete topic suggestion' });
    expect(managerPacket.packet.proposal.retrievalReceipt).toHaveLength(2);
    expect(JSON.stringify(managerPacket)).not.toContain('PRIVATE_SENTINEL');
    await expect(managerRun.definition.execute({ operation: 'screen-discovery-subject', subjectId, reviewerAgentId: author.id },
      { agent: managerRun.agent, name: managerRun.definition.name })).rejects.toThrow('agent-discovery-reviewer-unavailable');
    const screened = JSON.parse((await managerRun.definition.execute({ operation: 'screen-discovery-subject', subjectId, reviewerAgentId: reviewer.id },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    expect(screened).toMatchObject({ status: 'review_assigned', reviewerAgentId: reviewer.id });
    const managerGenericRead = JSON.parse((await managerRun.definition.execute({ operation: 'read', handoffId: managerTask.id },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    expect(JSON.stringify(managerGenericRead)).not.toContain('PRIVATE_SENTINEL');
    const managerWorkflowSuggestion = JSON.parse((await managerRun.definition.execute({ operation: 'suggest', handoffId: managerTask.id },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    expect(JSON.stringify(managerWorkflowSuggestion)).not.toContain('PRIVATE_SENTINEL');
    const beforeRepeat = store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs WHERE request_id LIKE ?').get(`${subjectId}%`).count;
    const repeatedScreen = JSON.parse((await managerRun.definition.execute({ operation: 'screen-discovery-subject', subjectId, reviewerAgentId: reviewer.id },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    expect(repeatedScreen.reviewHandoffId).toBe(screened.reviewHandoffId);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_handoffs WHERE request_id LIKE ?').get(`${subjectId}%`).count).toBe(beforeRepeat);
    const managerSubjectList = JSON.parse((await managerRun.definition.execute({ operation: 'read-discovery-subject' },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    const secondSubjectId = managerSubjectList.items.find((item) => item.subjectId === secondRecommendation.recommendationId)?.subjectId;
    const exhaustedSubjectId = managerSubjectList.items.find((item) => item.subjectId === exhaustedRecommendation.recommendationId)?.subjectId;
    const reworkSubjectId = managerSubjectList.items.find((item) => item.subjectId === reworkProposal.proposalId)?.subjectId;
    const thirdSubjectId = thirdProposal.proposalId;
    expect(secondSubjectId).toBeTruthy(); expect(exhaustedSubjectId).toBeTruthy(); expect(reworkSubjectId).toBeTruthy(); expect(thirdSubjectId).toBeTruthy();
    const secondManagerPacket = JSON.parse((await managerRun.definition.execute({ operation: 'read-discovery-subject', subjectId: secondSubjectId },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    expect(secondManagerPacket.packet.proposal.publicTopic).toBe('synthetic review topic');
    expect(secondManagerPacket.packet.recommendation).toMatchObject({ recommendationId: secondSubjectId, rationale: '这一具体候选与目标受众匹配。' });
    const secondScreened = JSON.parse((await managerRun.definition.execute({ operation: 'screen-discovery-subject', subjectId: secondSubjectId, reviewerAgentId: reviewer.id },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    expect(secondScreened).toMatchObject({ status: 'review_assigned', reviewerAgentId: reviewer.id });
    expect(secondScreened.reviewHandoffId).not.toBe(screened.reviewHandoffId);
    const exhaustedScreened = JSON.parse((await managerRun.definition.execute({ operation: 'screen-discovery-subject', subjectId: exhaustedSubjectId, reviewerAgentId: reviewer.id },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    expect(exhaustedScreened).toMatchObject({ status: 'review_assigned', reviewerAgentId: reviewer.id });
    const reworkScreened = JSON.parse((await managerRun.definition.execute({ operation: 'screen-discovery-subject', subjectId: reworkSubjectId, reviewerAgentId: reviewer.id },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    expect(reworkScreened).toMatchObject({ status: 'review_assigned', reviewerAgentId: reviewer.id });
    const thirdScreened = JSON.parse((await managerRun.definition.execute({ operation: 'screen-discovery-subject', subjectId: thirdSubjectId, reviewerAgentId: reviewer.id },
      { agent: managerRun.agent, name: managerRun.definition.name })).result);
    expect(thirdScreened).toMatchObject({ status: 'review_assigned', reviewerAgentId: reviewer.id });
    expect(product.goalWorkflow.get(managerTask.id).steps).toHaveLength(5);
    const reviewTask = store.getHandoff(screened.reviewHandoffId);
    await grantNative(reviewTask.id); const reviewerRun = activate(reviewTask, 'reviewer');
    store.db.prepare('UPDATE workbench_preview_douyin_accounts SET card_id=? WHERE account_identity=?').run('another-synthetic-card', 'synthetic-review-account');
    await expect(reviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: reviewerRun.agent, name: reviewerRun.definition.name })).rejects.toThrow('agent-discovery-source-account-scope-changed');
    store.db.prepare('UPDATE workbench_preview_douyin_accounts SET card_id=? WHERE account_identity=?').run(card.id, 'synthetic-review-account');
    store.db.prepare('UPDATE workbench_preview_douyin_snapshots SET works_json=? WHERE snapshot_id=?')
      .run(JSON.stringify([{ workId: 'synthetic-work', title: 'changed during review', visibility: 'published', releaseDate: '2026-11-14' }]), 'synthetic-review-snapshot');
    await expect(reviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: reviewerRun.agent, name: reviewerRun.definition.name })).rejects.toThrow('agent-discovery-source-snapshot-scope-changed');
    store.db.prepare('UPDATE workbench_preview_douyin_snapshots SET works_json=? WHERE snapshot_id=?')
      .run(JSON.stringify([{ workId: 'synthetic-work', title: 'synthetic published work', visibility: 'published', releaseDate: '2026-11-14' }]), 'synthetic-review-snapshot');
    await product.archiveWorkspace.removeCardArchiveLink(card.id, archivePath);
    await expect(reviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: reviewerRun.agent, name: reviewerRun.definition.name })).rejects.toThrow('agent-discovery-source-archive-scope-changed');
    await product.archiveWorkspace.saveCardArchiveLink(card.id, archivePath);
    await product.archiveWorkspace.removeCardArchiveLink(card.id, archivePath);
    const reboundArchiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-discovery-rebound-archive-'));
    dirs.push(reboundArchiveRoot);
    await product.archiveWorkspace.bindArchiveLocation(reboundArchiveRoot, { switchArchive: true });
    await expect(reviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: reviewerRun.agent, name: reviewerRun.definition.name })).rejects.toThrow('agent-discovery-source-archive-binding-changed');
    await product.archiveWorkspace.bindArchiveLocation(archiveRoot, { switchArchive: true });
    store.db.prepare('UPDATE archive_workspace_location SET binding_id=? WHERE id=1').run(archiveBinding.bindingId);
    await product.archiveWorkspace.saveCardArchiveLink(card.id, archivePath);
    store.db.prepare('UPDATE workbench_agent_discovery_proposals SET rationale=? WHERE proposal_id=?')
      .run('tampered during assigned review', subjectId);
    await expect(reviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: reviewerRun.agent, name: reviewerRun.definition.name })).rejects.toThrow('agent-discovery-submitted-content-changed');
    store.db.prepare('UPDATE workbench_agent_discovery_proposals SET rationale=? WHERE proposal_id=?').run(originalRationale, subjectId);
    const receiptDuringReview = JSON.parse(frozenResult);
    receiptDuringReview.receipt.retrievals[0].title = 'tampered receipt during review';
    store.db.prepare('UPDATE workbench_agent_discovery_proposals SET result_json=? WHERE proposal_id=?')
      .run(JSON.stringify(receiptDuringReview), subjectId);
    await expect(reviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: reviewerRun.agent, name: reviewerRun.definition.name })).rejects.toThrow('agent-discovery-retrieval-receipt-changed');
    store.db.prepare('UPDATE workbench_agent_discovery_proposals SET result_json=? WHERE proposal_id=?').run(frozenResult, subjectId);
    onCatalogRead = () => store.db.prepare('UPDATE workbench_handoffs SET execution_request_id=? WHERE id=?').run('changed-during-authorization', reviewTask.id);
    await expect(reviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: reviewerRun.agent, name: reviewerRun.definition.name })).rejects.toThrow('goal-workflow-operation-not-authorized');
    store.db.prepare('UPDATE workbench_handoffs SET execution_request_id=? WHERE id=?').run('reviewer-request', reviewTask.id);
    onCatalogRead = () => store.db.prepare('UPDATE workbench_handoffs SET goal=? WHERE id=?').run('changed goal while authorization awaited', reviewTask.id);
    await expect(reviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: reviewerRun.agent, name: reviewerRun.definition.name })).rejects.toThrow('goal-workflow-tool-task-stale');
    store.db.prepare('UPDATE workbench_handoffs SET goal=? WHERE id=?').run(reviewTask.goal, reviewTask.id);
    const reviewerPacket = JSON.parse((await reviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: reviewerRun.agent, name: reviewerRun.definition.name })).result);
    expect(reviewerPacket.packet.proposal.retrievalReceipt[0]).toMatchObject({ approvalId: searchApproval.approvalId, host: 'public.example.org' });
    expect(JSON.stringify(reviewerPacket)).not.toContain('PRIVATE_SENTINEL');
    const rootRead = JSON.parse((await reviewerRun.definition.execute({ operation: 'read', handoffId: managerTask.id },
      { agent: reviewerRun.agent, name: reviewerRun.definition.name })).result);
    expect(JSON.stringify(rootRead)).not.toContain('PRIVATE_SENTINEL');
    expect(rootRead.review).toMatchObject({ subjectId, packetDigest: screened.packetDigest });
    const reviewSummary = { subjectId, packetDigest: screened.packetDigest, decision: 'accept', note: '独立核对了建议和公开回执。' };
    activateCompleted(reviewTask, 'reviewer', { summary: JSON.stringify(reviewSummary), evidence: ['synthetic completed reviewer result'] });
    const otherCard = store.saveCard({ title: 'Synthetic unrelated card', projectName: card.projectName });
    const unrelated = [
      store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic CEO on another card', cardId: otherCard.id, agentId: DEFAULT_CEO_AGENT_ID }),
      store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic employee on this card', cardId: card.id, agentId: author.id }),
      store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic completed CEO task', cardId: card.id, agentId: DEFAULT_CEO_AGENT_ID }),
    ];
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed' WHERE id=?").run(unrelated[2].id);
    const updateSnapshot = store.db.prepare('UPDATE workbench_handoffs SET snapshot_json=? WHERE id=?');
    for (const task of unrelated) updateSnapshot.run('{unrelated-unreadable-snapshot', task.id);
    let managerCaptured;
    try {
      managerCaptured = JSON.parse((await managerRun.definition.execute({ operation: 'capture-discovery-review-result', subjectId },
        { agent: managerRun.agent, name: managerRun.definition.name })).result);
    } finally {
      for (const task of unrelated) updateSnapshot.run(JSON.stringify(task.snapshot), task.id);
    }
    expect(managerCaptured).toMatchObject({ status: 'accepted', subjectId, ceoHandoffId: expect.any(String),
      sourceWorkflowRootHandoffId: null });
    const managerCapturedView = product.invokeOwnerAction('listAgentDiscoveryProposals', []).find((item) => item.proposalId === subjectId);
    expect(managerCapturedView.reviewAssignment.ceoHandoffId).toBe(managerCaptured.ceoHandoffId);
    await product.onHandoffTerminal(reviewTask.id);
    reviewerRun.dispose();
    expect(product.invokeOwnerAction('listAgentDiscoveryProposals', []).find((item) => item.proposalId === subjectId).reviewAssignment)
      .toMatchObject({ reviewStatus: 'accepted', reviewerResultDigest: expect.any(String), ceoHandoffId: managerCaptured.ceoHandoffId });
    const secondReviewTask = store.getHandoff(secondScreened.reviewHandoffId);
    await grantNative(secondReviewTask.id); const secondReviewerRun = activate(secondReviewTask, 'reviewer-second');
    const secondReviewerPacket = JSON.parse((await secondReviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: secondReviewerRun.agent, name: secondReviewerRun.definition.name })).result);
    const secondReviewSummary = { subjectId: secondSubjectId, packetDigest: secondScreened.packetDigest,
      decision: 'accept', note: '独立核对了第二项建议。' };
    activateCompleted(secondReviewTask, 'reviewer-second', { summary: JSON.stringify(secondReviewSummary), evidence: ['synthetic second reviewer result'] });
    const ownerCaptured = await product.invokeOwnerAction('captureCompletedAgentDiscoveryReview', [{ subjectId: secondSubjectId }]);
    expect(ownerCaptured).toMatchObject({ status: 'accepted', subjectId: secondSubjectId, ceoHandoffId: expect.any(String),
      sourceWorkflowRootHandoffId: null });
    await product.onHandoffTerminal(secondReviewTask.id);
    secondReviewerRun.dispose();
    expect(product.invokeOwnerAction('listAgentDiscoveryProposals', []).find((item) => item.proposalId === proposal.proposalId)
      .recommendations.find((item) => item.recommendationId === secondSubjectId).reviewAssignment.ceoHandoffId).toBe(ownerCaptured.ceoHandoffId);
    expect(secondReviewerPacket.packet.recommendation.recommendationId).toBe(secondSubjectId);
    const exhaustedReviewTask = store.getHandoff(exhaustedScreened.reviewHandoffId);
    await grantNative(exhaustedReviewTask.id); const exhaustedReviewerRun = activate(exhaustedReviewTask, 'reviewer-budget');
    const exhaustedReviewerPacket = JSON.parse((await exhaustedReviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: exhaustedReviewerRun.agent, name: exhaustedReviewerRun.definition.name })).result);
    const exhaustedReviewSummary = { subjectId: exhaustedSubjectId, packetDigest: exhaustedScreened.packetDigest,
      decision: 'reject', note: '现有证据不足以支持此项建议。' };
    activateCompleted(exhaustedReviewTask, 'reviewer-budget', { summary: JSON.stringify(exhaustedReviewSummary), evidence: ['synthetic budget-path reviewer result'] });
    await product.onHandoffTerminal(exhaustedReviewTask.id);
    exhaustedReviewerRun.dispose();
    expect(exhaustedReviewerPacket.packet.recommendation.recommendationId).toBe(exhaustedSubjectId);
    const reworkReviewTask = store.getHandoff(reworkScreened.reviewHandoffId);
    await grantNative(reworkReviewTask.id); const reworkReviewerRun = activate(reworkReviewTask, 'reviewer-rework');
    const reworkReviewerPacket = JSON.parse((await reworkReviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: reworkReviewerRun.agent, name: reworkReviewerRun.definition.name })).result);
    const reworkReviewSummary = { subjectId: reworkSubjectId, packetDigest: reworkScreened.packetDigest,
      decision: 'rework', note: '请补充目标受众与来源限制。' };
    activateCompleted(reworkReviewTask, 'reviewer-rework', { summary: JSON.stringify(reworkReviewSummary), evidence: ['synthetic rework feedback'] });
    await product.onHandoffTerminal(reworkReviewTask.id);
    reworkReviewerRun.dispose();
    expect(reworkReviewerPacket.packet.subjectId).toBe(reworkSubjectId);
    expect(product.goalWorkflow.get(managerTask.id).steps.map((step) => step.status)).toEqual(['accepted', 'accepted', 'rework', 'rework', 'submitted']);
    const thirdReviewTask = store.getHandoff(thirdScreened.reviewHandoffId);
    await grantNative(thirdReviewTask.id); const thirdReviewerRun = activate(thirdReviewTask, 'reviewer-third');
    const thirdReviewerPacket = JSON.parse((await thirdReviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: thirdReviewerRun.agent, name: thirdReviewerRun.definition.name })).result);
    const thirdReviewSummary = { subjectId: thirdSubjectId, packetDigest: thirdScreened.packetDigest,
      decision: 'accept', note: '同源第三建议通过独立核验。' };
    activateCompleted(thirdReviewTask, 'reviewer-third', { summary: JSON.stringify(thirdReviewSummary), evidence: ['synthetic third review'] });
    await product.onHandoffTerminal(thirdReviewTask.id);
    thirdReviewerRun.dispose();
    expect(thirdReviewerPacket.packet.proposal.rationale).toContain('third independent suggestion');
    expect(store.db.prepare('SELECT status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(thirdSubjectId).status).toBe('accepted');
    const feedbackManagerRun = managerRun;
    const rejectedFeedback = JSON.parse((await feedbackManagerRun.definition.execute({ operation: 'read-discovery-subject', subjectId: exhaustedSubjectId },
      { agent: feedbackManagerRun.agent, name: feedbackManagerRun.definition.name })).result);
    const reworkFeedback = JSON.parse((await feedbackManagerRun.definition.execute({ operation: 'read-discovery-subject', subjectId: reworkSubjectId },
      { agent: feedbackManagerRun.agent, name: feedbackManagerRun.definition.name })).result);
    expect(rejectedFeedback).toMatchObject({ status: 'rejected', reviewFeedback: { decision: 'reject', note: '现有证据不足以支持此项建议。' } });
    expect(reworkFeedback).toMatchObject({ status: 'rework', reviewFeedback: { decision: 'rework', note: '请补充目标受众与来源限制。' } });
    expect(JSON.stringify(reworkFeedback)).not.toContain('PRIVATE_SENTINEL');

    const inboxLinks = store.db.prepare('SELECT subject_id AS subjectId,handoff_id AS handoffId FROM workbench_agent_discovery_ceo_inbox ORDER BY subject_id').all();
    expect(inboxLinks.filter((item) => [subjectId, secondSubjectId, exhaustedSubjectId, thirdSubjectId].includes(item.subjectId)).map((item) => item.handoffId).filter((id, index, all) => all.indexOf(id) === index)).toHaveLength(1);
    const ceoTask = store.getHandoff(inboxLinks.find((item) => item.subjectId === subjectId).handoffId);
    expect(ceoTask).toMatchObject({ agentId: DEFAULT_CEO_AGENT_ID, cardId: card.id, execution: { status: 'pending' } });
    let childStarts = 0; let childStartAttempts = 0; let failChildStartOnce = true;
    product.attachExecutor({ async start(handoffId) {
      childStartAttempts++;
      if (failChildStartOnce) { failChildStartOnce = false; throw new Error('synthetic-start-not-accepted'); }
      childStarts++;
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=?,execution_started_at=? WHERE id=?`)
        .run(`synthetic-child-session-${childStartAttempts}`, `synthetic-child-request-${childStartAttempts}`, new Date().toISOString(), handoffId);
      return { accepted: true, handoffId };
    } });
    product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: ceoTask.id, action: 'plan', steps: [
      { title: 'reviewed synthetic topic action', acceptance: 'preserve the bounded accepted suggestion', executionKind: 'local_text' },
      { title: 'second reviewed synthetic recommendation', acceptance: 'preserve only its bounded recommendation', executionKind: 'local_text' },
      { title: 'third reviewed same-source recommendation', acceptance: 'preserve the independent third suggestion', executionKind: 'local_text' },
    ] }]);
    const workflow = product.goalWorkflow.get(ceoTask.id);
    const adoptionStep = workflow.steps[0];
    const assignments = { assigneeAgentIds: Object.fromEntries(workflow.steps.map((step) => [step.id, author.id])),
      reviewerAgentIds: Object.fromEntries(workflow.steps.map((step) => [step.id, reviewer.id])) };
    const continuationPreview = await product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: ceoTask.id, ...assignments }]);
    expect(continuationPreview).toMatchObject({ deferDiscoveryUntilClaim: true,
      discoverySubjects: expect.arrayContaining([expect.objectContaining({ subjectId, status: 'accepted' })]) });
    await product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: ceoTask.id, ...assignments,
      expectedPreviewDigest: continuationPreview.previewDigest, expiresAt: Date.now() + 10 * 60_000, maxModelRequests: 8, maxDispatches: 4 }]);
    const continuation = product.goalWorkflowContinuation;
    expect(childStarts).toBe(0);
    await grantNative(ceoTask.id); const ceoRun = activate(ceoTask, 'ceo');
    const ceoSubjects = JSON.parse((await ceoRun.definition.execute({ operation: 'read-discovery-subject' },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(ceoSubjects.items.map((item) => item.subjectId)).toContain(subjectId);
    const ceoPacket = JSON.parse((await ceoRun.definition.execute({ operation: 'read-discovery-subject', subjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(ceoPacket.packet.proposal.publicTopic).toBe('synthetic review topic');
    const reworkCeoPacket = JSON.parse((await ceoRun.definition.execute({ operation: 'read-discovery-subject', subjectId: reworkSubjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(reworkCeoPacket).toMatchObject({ status: 'rework', reviewFeedback: { decision: 'rework' } });
    const competingPendingCeo = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic pending CEO inbox competitor', cardId: card.id,
      agentId: DEFAULT_CEO_AGENT_ID });
    store.db.prepare(`UPDATE workbench_agent_discovery_ceo_inbox SET handoff_id=?,created_at='0000-synthetic-first'
      WHERE subject_id=?`).run(competingPendingCeo.id, reworkSubjectId);
    await expect(ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: reworkSubjectId,
      adoptionStepId: adoptionStep.id, agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).rejects.toThrow();
    await expect(ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: exhaustedSubjectId,
      adoptionStepId: adoptionStep.id, agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).rejects.toThrow();
    await expect(ceoRun.definition.execute({ operation: 'create-discovery-rework-task', subjectId: exhaustedSubjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).rejects.toThrow('agent-discovery-rework-unavailable');
    const reworkTaskResult = JSON.parse((await ceoRun.definition.execute({ operation: 'create-discovery-rework-task', subjectId: reworkSubjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    const reworkTask = store.getHandoff(reworkTaskResult.handoffId);
    expect(reworkTask).toMatchObject({ execution: { status: 'pending' }, cardId: card.id, agentId: author.id });
    await grantNative(reworkTask.id); const reworkAuthorRun = activate(reworkTask, 'rework-author');
    const authorFeedback = JSON.parse((await reworkAuthorRun.definition.execute({ operation: 'read-discovery-subject', subjectId: reworkSubjectId },
      { agent: reworkAuthorRun.agent, name: reworkAuthorRun.definition.name })).result);
    expect(authorFeedback.reviewFeedback.note).toBe('请补充目标受众与来源限制。');
    const revised = JSON.parse((await reworkAuthorRun.definition.execute({ operation: 'submit-topic-proposal', parentSubjectId: reworkSubjectId,
      publicTopic: 'synthetic revised topic', rationale: 'revised after actual review feedback', limitations: 'still synthetic',
      adoptionAdvice: 'request a fresh review' }, { agent: reworkAuthorRun.agent, name: reworkAuthorRun.definition.name })).result);
    expect(revised).toMatchObject({ status: 'submitted_for_review', supervisor: { status: 'awaiting_supervisor' } });
    const revisedSubject = store.db.prepare('SELECT subject_id AS subjectId,parent_subject_id AS parentSubjectId,status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?')
      .get(revised.proposalId);
    expect(revisedSubject).toMatchObject({ subjectId: revised.proposalId, parentSubjectId: reworkSubjectId, status: 'awaiting_supervisor' });
    activateCompleted(reworkTask, 'rework-author', { summary: 'synthetic revised result', evidence: ['fresh source result'] });
    await product.onHandoffTerminal(reworkTask.id);
    reworkAuthorRun.dispose();
    const revisedManagerTask = store.getHandoff(revised.supervisor.managerHandoffId);
    await grantNative(revisedManagerTask.id); const revisedManagerRun = activate(revisedManagerTask, 'revised-manager');
    const revisedManagerList = JSON.parse((await revisedManagerRun.definition.execute({ operation: 'read-discovery-subject' },
      { agent: revisedManagerRun.agent, name: revisedManagerRun.definition.name })).result);
    expect(revisedManagerList.items.map((item) => item.subjectId)).toContain(revised.proposalId);
    const revisedScreened = JSON.parse((await revisedManagerRun.definition.execute({ operation: 'screen-discovery-subject',
      subjectId: revised.proposalId, reviewerAgentId: reviewer.id }, { agent: revisedManagerRun.agent, name: revisedManagerRun.definition.name })).result);
    revisedManagerRun.dispose();
    const revisedReviewTask = store.getHandoff(revisedScreened.reviewHandoffId);
    await grantNative(revisedReviewTask.id); const revisedReviewerRun = activate(revisedReviewTask, 'revised-reviewer');
    const revisedPacket = JSON.parse((await revisedReviewerRun.definition.execute({ operation: 'read-discovery-review-packet' },
      { agent: revisedReviewerRun.agent, name: revisedReviewerRun.definition.name })).result);
    expect(revisedPacket.packet.reworkParent).toMatchObject({ subjectId: reworkSubjectId, reviewFeedback: { decision: 'rework' } });
    const revisedReview = { subjectId: revised.proposalId, packetDigest: revisedScreened.packetDigest, decision: 'accept',
      note: '已基于新证据重新审核。' };
    activateCompleted(revisedReviewTask, 'revised-reviewer', { summary: JSON.stringify(revisedReview), evidence: ['fresh independent review'] });
    await product.onHandoffTerminal(revisedReviewTask.id);
    revisedReviewerRun.dispose();
    expect(store.db.prepare('SELECT status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(reworkSubjectId).status).toBe('rework');
    expect(store.db.prepare('SELECT status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(revised.proposalId).status).toBe('accepted');
    expect(store.db.prepare('SELECT handoff_id AS handoffId FROM workbench_agent_discovery_ceo_inbox WHERE subject_id=?').get(revised.proposalId).handoffId)
      .toBe(ceoTask.id);
    expect(product.goalWorkflow.get(ceoTask.id).steps[2]).toMatchObject({ status: 'planned', assigneeId: null, reviewerAgentId: null });
    const rejectedAction = JSON.parse((await ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: revised.proposalId,
      adoptionStepId: 'outside-business-step', agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    const rejectedActionRequest = store.listReviewRequests().find((item) => item.id === rejectedAction.reviewRequestId);
    expect(rejectedAction).toMatchObject({ status: 'pending_user', risk: 'outside_scope' });
    expect(store.decideReviewRequest({ id: rejectedActionRequest.id, decision: 'reject', reason: 'synthetic owner rejects this business action' }).status).toBe('rejected');
    const beforeRejectedRetry = continuation.get(ceoTask.id);
    const rejectedRetry = JSON.parse((await ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: revised.proposalId,
      adoptionStepId: workflow.steps[2].id, agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(rejectedRetry).toMatchObject({ status: 'user_decided_rejected', reviewRequestId: rejectedActionRequest.id });
    expect(continuation.get(ceoTask.id).dispatches).toBe(beforeRejectedRetry.dispatches);
    expect(continuation.get(ceoTask.id).tasks).toHaveLength(beforeRejectedRetry.tasks.length);
    expect(store.db.prepare('SELECT status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(revised.proposalId).status)
      .toBe('pending_user');
    const unrelatedCard = store.saveCard({ title: 'synthetic other card', projectName: 'synthetic unrelated project', responsibleAgentId: null });
    const unrelatedCeoTask = store.createHandoff({ requestId: randomUUID(), goal: 'unrelated CEO task', cardId: unrelatedCard.id, agentId: DEFAULT_CEO_AGENT_ID });
    await grantNative(unrelatedCeoTask.id); const unrelatedCeoRun = activate(unrelatedCeoTask, 'unrelated-ceo');
    await expect(unrelatedCeoRun.definition.execute({ operation: 'read-discovery-subject', subjectId },
      { agent: unrelatedCeoRun.agent, name: unrelatedCeoRun.definition.name })).rejects.toThrow('agent-discovery-subject-reader-scope-required');
    unrelatedCeoRun.dispose();
    const directAdoption = JSON.parse((await ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId,
      adoptionStepId: adoptionStep.id, agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    const adoptedTask = store.getHandoff(directAdoption.handoffId);
    expect(directAdoption).toMatchObject({ subjectId, status: 'adopted_pending', stepId: adoptionStep.id });
    expect(store.listReviewRequests()).toEqual([expect.objectContaining({
      id: rejectedActionRequest.id, status: 'rejected', decidedBy: 'owner'
    })]);
    expect(adoptedTask.execution).toMatchObject({ status: 'pending', sessionId: null, requestId: null });
    expect(store.getNativeTextAuthorization(adoptedTask.id)).toBeNull();
    expect(continuation.get(ceoTask.id)).toMatchObject({ dispatches: 1, tasks: [{ handoffId: adoptedTask.id, pendingOnly: 1 }] });
    const repeated = JSON.parse((await ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId,
      adoptionStepId: adoptionStep.id, agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(repeated).toMatchObject({ status: 'adopted_pending', handoffId: adoptedTask.id });
    expect(continuation.get(ceoTask.id).dispatches).toBe(1);
    await expect(ceoRun.definition.execute({ operation: 'activate-discovery-adoption', subjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).rejects.toThrow('synthetic-start-not-accepted');
    const authorizationAfterStartFailure = store.getNativeTextAuthorization(adoptedTask.id)?.authorizationId;
    expect(authorizationAfterStartFailure).toEqual(expect.any(String));
    expect(continuation.get(ceoTask.id).tasks[0]).toMatchObject({ handoffId: adoptedTask.id, pendingOnly: 1, status: 'queued' });
    const activated = JSON.parse((await ceoRun.definition.execute({ operation: 'activate-discovery-adoption', subjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(activated).toMatchObject({ subjectId, adoptionHandoffId: adoptedTask.id, status: 'started' });
    expect(childStarts).toBe(1); expect(childStartAttempts).toBe(2);
    expect(store.getNativeTextAuthorization(adoptedTask.id).authorizationId).toEqual(expect.any(String));
    expect(store.getNativeTextAuthorization(adoptedTask.id).authorizationId).toBe(authorizationAfterStartFailure);
    expect(continuation.get(ceoTask.id).tasks[0]).toMatchObject({ handoffId: adoptedTask.id, pendingOnly: 0, status: 'running' });
    const activatedAgain = JSON.parse((await ceoRun.definition.execute({ operation: 'activate-discovery-adoption', subjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(activatedAgain.status).toBe('started');
    expect(childStarts).toBe(1); expect(childStartAttempts).toBe(2);
    const adoptedWorkerRun = activate(adoptedTask, 'adopted-worker');
    const adoptedWorkerList = JSON.parse((await adoptedWorkerRun.definition.execute({ operation: 'read-discovery-subject' },
      { agent: adoptedWorkerRun.agent, name: adoptedWorkerRun.definition.name })).result);
    expect(adoptedWorkerList.items.map((item) => item.subjectId)).toEqual([subjectId]);
    const adoptedWorkerSubjectId = adoptedWorkerList.items[0].subjectId;
    const adoptedWorkerPacket = JSON.parse((await adoptedWorkerRun.definition.execute({ operation: 'read-discovery-subject', subjectId: adoptedWorkerSubjectId },
      { agent: adoptedWorkerRun.agent, name: adoptedWorkerRun.definition.name })).result);
    expect(adoptedWorkerPacket.packet.proposal.publicTopic).toBe('synthetic review topic');
    adoptedWorkerRun.dispose();
    activateCompleted(adoptedTask, 'adopted-worker', { summary: 'synthetic adopted task completed', evidence: ['local fake completion'] });
    await product.onHandoffTerminal(adoptedTask.id);
    const afterAdoptedCompletion = product.goalWorkflow.get(ceoTask.id);
    expect(afterAdoptedCompletion.steps[0].status).toBe('submitted');
    expect(afterAdoptedCompletion.steps[1].status).toBe('planned');
    expect(childStarts).toBe(2);
    expect(continuation.get(ceoTask.id).tasks).toHaveLength(2);
    const beforeReusedStep = store.listHandoffs().length;
    await expect(ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: secondSubjectId,
      adoptionStepId: adoptionStep.id, agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name }))
      .rejects.toThrow('goal-workflow-discovery-adoption-step-already-bound');
    expect(store.db.prepare('SELECT status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(secondSubjectId).status).toBe('accepted');
    expect(store.listReviewRequests()).toEqual([expect.objectContaining({
      id: rejectedActionRequest.id, status: 'rejected', decidedBy: 'owner'
    })]);
    expect(store.listHandoffs()).toHaveLength(beforeReusedStep);
    expect(continuation.get(ceoTask.id).dispatches).toBe(2);
    const secondStep = workflow.steps[1];
    const ceoSubjectList = JSON.parse((await ceoRun.definition.execute({ operation: 'read-discovery-subject' },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(ceoSubjectList.items.map((item) => item.subjectId)).toContain(secondSubjectId);
    const secondCeoPacket = JSON.parse((await ceoRun.definition.execute({ operation: 'read-discovery-subject', subjectId: secondSubjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(secondCeoPacket.packet.recommendation.recommendationId).toBe(secondSubjectId);
    const thirdCeoPacket = JSON.parse((await ceoRun.definition.execute({ operation: 'read-discovery-subject', subjectId: thirdSubjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(thirdCeoPacket.packet.proposal.publicTopic).toBe('synthetic third same-source topic');
    const secondAdoption = JSON.parse((await ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: secondSubjectId,
      adoptionStepId: secondStep.id, agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(secondAdoption).toMatchObject({ status: 'adopted_pending', subjectId: secondSubjectId, stepId: secondStep.id });
    const secondAdoptedTask = store.getHandoff(secondAdoption.handoffId);
    expect(secondAdoptedTask.id).not.toBe(adoptedTask.id);
    expect(continuation.get(ceoTask.id)).toMatchObject({ dispatches: 3 });
    const secondActivation = JSON.parse((await ceoRun.definition.execute({ operation: 'activate-discovery-adoption', subjectId: secondSubjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(secondActivation).toMatchObject({ status: 'started', adoptionHandoffId: secondAdoptedTask.id });
    activateCompleted(secondAdoptedTask, 'second-adopted-worker', { summary: 'synthetic second adopted worker completed', evidence: ['second local fake completion'] });
    await product.onHandoffTerminal(secondAdoptedTask.id);
    expect(product.goalWorkflow.get(ceoTask.id).steps.slice(0, 2).map((step) => step.status)).toEqual(['submitted', 'submitted']);
    expect(continuation.get(ceoTask.id).tasks.filter((task) => ['executor', 'reviewer'].includes(task.role))).toHaveLength(4);
    expect(continuation.get(ceoTask.id).dispatches).toBe(4);
    const waitingRevised = JSON.parse((await ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: revised.proposalId,
      adoptionStepId: workflow.steps[2].id, agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(waitingRevised).toMatchObject({ status: 'user_decided_rejected', subjectId: revised.proposalId,
      reviewRequestId: rejectedActionRequest.id });
    expect(store.db.prepare('SELECT execution_status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(revised.proposalId).execution_status)
      .not.toBe('adopted_pending');
    expect(continuation.get(ceoTask.id).dispatches).toBe(4);
    const highRiskSelection = JSON.parse((await ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: thirdSubjectId,
      adoptionStepId: 'outside-business-step', agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(highRiskSelection).toMatchObject({ status: 'pending_user', risk: 'outside_scope', subjectId: thirdSubjectId });
    const highRiskRequest = store.listReviewRequests().find((item) => item.id === highRiskSelection.reviewRequestId);
    expect(highRiskRequest).toMatchObject({ id: highRiskSelection.reviewRequestId, handoffId: thirdCeoPacket.reviewHandoffId,
      risk: 'outside_scope', status: 'pending_user' });
    expect(highRiskRequest.resultDigest).toBe(store.readReviewableResult(thirdCeoPacket.reviewHandoffId).resultDigest);
    const repeatedHighRisk = JSON.parse((await ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: thirdSubjectId,
      adoptionStepId: 'outside-business-step', agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(repeatedHighRisk).toMatchObject({ status: 'pending_user', reviewRequestId: highRiskRequest.id });
    expect(store.listReviewRequests()).toHaveLength(2);
    const acceptedHighRisk = store.decideReviewRequest({ id: highRiskRequest.id, decision: 'accept', reason: 'synthetic owner accepts the reviewed result' });
    expect(acceptedHighRisk.status).toBe('accepted');
    const pendingTasksBeforeAcceptedRetry = continuation.get(ceoTask.id).tasks.length;
    const pendingDispatchesBeforeAcceptedRetry = continuation.get(ceoTask.id).dispatches;
    const continuationStamp = store.db.prepare('SELECT grant_id AS grantId,status,expires_at AS expiresAt FROM workbench_goal_workflow_continuations WHERE root_handoff_id=?').get(ceoTask.id);
    const retryAcceptedWithNoResources = async () => JSON.parse((await ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: thirdSubjectId,
      adoptionStepId: workflow.steps[2].id, agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    store.db.prepare("UPDATE workbench_goal_workflow_continuations SET expires_at=0 WHERE grant_id=?").run(continuationStamp.grantId);
    const expiredRetry = await retryAcceptedWithNoResources();
    expect(expiredRetry).toMatchObject({ status: 'awaiting_execution_authorization', subjectId: thirdSubjectId });
    expect(continuation.get(ceoTask.id).dispatches).toBe(pendingDispatchesBeforeAcceptedRetry);
    expect(continuation.get(ceoTask.id).tasks).toHaveLength(pendingTasksBeforeAcceptedRetry);
    store.db.prepare('UPDATE workbench_goal_workflow_continuations SET expires_at=? WHERE grant_id=?').run(continuationStamp.expiresAt, continuationStamp.grantId);
    store.db.prepare("UPDATE workbench_goal_workflow_continuations SET status='revoked' WHERE grant_id=?").run(continuationStamp.grantId);
    const revokedRetry = await retryAcceptedWithNoResources();
    expect(revokedRetry).toMatchObject({ status: 'awaiting_execution_authorization', subjectId: thirdSubjectId });
    expect(continuation.get(ceoTask.id).dispatches).toBe(pendingDispatchesBeforeAcceptedRetry);
    expect(continuation.get(ceoTask.id).tasks).toHaveLength(pendingTasksBeforeAcceptedRetry);
    store.db.prepare("UPDATE workbench_goal_workflow_continuations SET status='active' WHERE grant_id=?").run(continuationStamp.grantId);
    const retryAfterAcceptedDecision = JSON.parse((await ceoRun.definition.execute({ operation: 'adopt-discovery-subject', subjectId: thirdSubjectId,
      adoptionStepId: workflow.steps[2].id, agentId: author.id }, { agent: ceoRun.agent, name: ceoRun.definition.name })).result);
    expect(retryAfterAcceptedDecision).toMatchObject({ status: 'awaiting_execution_authorization', subjectId: thirdSubjectId });
    expect(continuation.get(ceoTask.id).tasks).toHaveLength(pendingTasksBeforeAcceptedRetry);
    expect(continuation.get(ceoTask.id).dispatches).toBe(pendingDispatchesBeforeAcceptedRetry);
    expect(store.db.prepare('SELECT execution_status FROM workbench_agent_discovery_review_subjects WHERE subject_id=?').get(thirdSubjectId)
      .execution_status).toBe('awaiting_authorization');
    expect(fakeProviderCalls).toBe(1);
    const adoptionTask = store.db.prepare("SELECT request_id AS requestId FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?").get(adoptedTask.id);
    store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET activation_claim_id='restart-claim',activation_state='claimed',
      pending_only=1,status='queued' WHERE request_id=?`).run(adoptionTask.requestId);
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='pending',execution_session_id=NULL,execution_request_id=NULL,
      execution_result_json=NULL,execution_started_at=NULL,execution_completed_at=NULL,execution_prompt_intent_at=NULL,
      execution_prompt_intent_authorization_id=NULL,execution_prompt_intent_session_id=NULL,execution_prompt_intent_request_id=NULL WHERE id=?`)
      .run(adoptedTask.id);
    const restartedContinuation = createGoalWorkflowContinuation({ store, workflow: product.goalWorkflow,
      resolveRoute: async () => ({ route: null }), issueNativeAuthorization: async () => { throw new Error('restart-must-not-issue-native'); },
      startHandoff: async () => { throw new Error('restart-must-not-start'); } });
    expect(restartedContinuation.get(ceoTask.id)).toMatchObject({ status: 'paused', reason: 'host-restarted' });
    expect(restartedContinuation.get(ceoTask.id).tasks.find((item) => item.handoffId === adoptedTask.id))
      .toMatchObject({ pendingOnly: 1, status: 'queued', activationState: null });
    expect(childStarts).toBe(4); expect(childStartAttempts).toBe(5);
    store.db.prepare(`UPDATE workbench_goal_workflow_continuations SET status='active' WHERE root_handoff_id=?`).run(ceoTask.id);
    store.db.prepare(`UPDATE workbench_goal_workflow_continuation_tasks SET activation_claim_id='unknown-claim',activation_state='claimed',
      pending_only=1,status='queued' WHERE request_id=?`).run(adoptionTask.requestId);
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='starting' WHERE id=?").run(adoptedTask.id);
    const unknownRestartContinuation = createGoalWorkflowContinuation({ store, workflow: product.goalWorkflow,
      resolveRoute: async () => ({ route: null }), issueNativeAuthorization: async () => { throw new Error('unknown-must-not-issue-native'); },
      startHandoff: async () => { throw new Error('unknown-must-not-start'); } });
    expect(unknownRestartContinuation.get(ceoTask.id)).toMatchObject({ status: 'unknown-result', reason: 'host-restarted-discovery-activation-unknown' });
    expect(unknownRestartContinuation.get(ceoTask.id).tasks.find((item) => item.handoffId === adoptedTask.id))
      .toMatchObject({ status: 'unknown', activationState: 'unknown' });
    expect(childStarts).toBe(4); expect(childStartAttempts).toBe(5);
    store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_completed_at=? WHERE id=?")
      .run(new Date().toISOString(), competingPendingCeo.id);
    activateCompleted(ceoTask, 'ceo-before-resume', { summary: 'CEO task ended while an accepted recommendation awaited execution authorization.' });
    await product.onHandoffTerminal(ceoTask.id);
    const resumedView = product.invokeOwnerAction('listAgentDiscoveryProposals', []).find((item) => item.proposalId === thirdSubjectId);
    const resumedCeoId = resumedView.reviewAssignment.ceoHandoffId;
    expect(resumedCeoId).not.toBe(ceoTask.id);
    const resumedCeoTask = store.getHandoff(resumedCeoId);
    expect(resumedCeoTask).toMatchObject({ agentId: DEFAULT_CEO_AGENT_ID, cardId: card.id, execution: { status: 'pending', sessionId: null, requestId: null } });
    expect(store.getHandoff(ceoTask.id).execution.status).toBe('completed');
    await expect(ceoRun.definition.execute({ operation: 'read-discovery-subject', subjectId: thirdSubjectId },
      { agent: ceoRun.agent, name: ceoRun.definition.name })).rejects.toThrow();
    expect(resumedView.reviewAssignment).toMatchObject({ executionStatus: 'awaiting_authorization', ceoHandoffStatus: 'pending' });
    product.invokeOwnerAction('updateGoalWorkflow', [{ handoffId: resumedCeoId, action: 'plan', steps: [
      { title: 'resume accepted discovery recommendation', acceptance: 'continue only within the accepted synthetic packet', executionKind: 'local_text', assigneeId: author.id, reviewerAgentId: reviewer.id },
    ] }]);
    const resumedPlan = product.goalWorkflow.get(resumedCeoId);
    const resumedAssignments = { assigneeAgentIds: { [resumedPlan.steps[0].id]: author.id }, reviewerAgentIds: { [resumedPlan.steps[0].id]: reviewer.id } };
    const resumedPreview = await product.invokeOwnerAction('previewGoalWorkflowContinuation', [{ handoffId: resumedCeoId, ...resumedAssignments }]);
    expect(resumedPreview.deferDiscoveryUntilClaim).toBe(true);
    await product.invokeOwnerAction('issueGoalWorkflowContinuation', [{ handoffId: resumedCeoId, ...resumedAssignments,
      expectedPreviewDigest: resumedPreview.previewDigest, expiresAt: Date.now() + 10 * 60_000, maxModelRequests: 2, maxDispatches: 2 }]);
    await grantNative(resumedCeoId);
    const resumedCeoRun = activate(resumedCeoTask, 'resumed-ceo');
    const resumedItems = JSON.parse((await resumedCeoRun.definition.execute({ operation: 'read-discovery-subject' },
      { agent: resumedCeoRun.agent, name: resumedCeoRun.definition.name })).result);
    expect(resumedItems.items.map((item) => item.subjectId)).toContain(thirdSubjectId);
    const resumedPacket = JSON.parse((await resumedCeoRun.definition.execute({ operation: 'read-discovery-subject', subjectId: thirdSubjectId },
      { agent: resumedCeoRun.agent, name: resumedCeoRun.definition.name })).result);
    expect(resumedPacket.packet.proposal.publicTopic).toBe('synthetic third same-source topic');
    const concurrentAdoptions = await Promise.allSettled([0, 1].map(() => resumedCeoRun.definition.execute({ operation: 'adopt-discovery-subject',
      subjectId: thirdSubjectId, adoptionStepId: resumedPlan.steps[0].id, agentId: author.id },
    { agent: resumedCeoRun.agent, name: resumedCeoRun.definition.name })));
    const successfulAdoptions = concurrentAdoptions.filter((item) => item.status === 'fulfilled');
    expect(successfulAdoptions.length).toBeGreaterThan(0);
    for (const rejected of concurrentAdoptions.filter((item) => item.status === 'rejected')) {
      expect(String(rejected.reason)).toMatch(/step-not-dispatchable|reservation-conflict|adoption-result-stale|authorize/u);
    }
    const resumedAdoption = JSON.parse(successfulAdoptions[0].value.result);
    expect(resumedAdoption).toMatchObject({ subjectId: thirdSubjectId, status: 'adopted_pending' });
    const resumedWorker = store.getHandoff(resumedAdoption.handoffId);
    expect(new Set(successfulAdoptions.map((item) => JSON.parse(item.value.result).handoffId))).toEqual(new Set([resumedWorker.id]));
    expect(continuation.get(resumedCeoId).tasks.filter((task) => task.stepId === resumedPlan.steps[0].id)).toHaveLength(1);
    expect(continuation.get(resumedCeoId).dispatches).toBe(1);
    expect(resumedWorker.execution).toMatchObject({ status: 'pending', sessionId: null, requestId: null });
    expect(store.getNativeTextAuthorization(resumedWorker.id)).toBeNull();
    const activationAttempts = childStartAttempts;
    const concurrentActivations = await Promise.allSettled([0, 1].map(() => resumedCeoRun.definition.execute({
      operation: 'activate-discovery-adoption', subjectId: thirdSubjectId },
    { agent: resumedCeoRun.agent, name: resumedCeoRun.definition.name })));
    const successfulActivations = concurrentActivations.filter((item) => item.status === 'fulfilled')
      .map((item) => JSON.parse(item.value.result));
    expect(successfulActivations.length).toBeGreaterThan(0);
    expect(new Set(successfulActivations.map((item) => item.adoptionHandoffId))).toEqual(new Set([resumedWorker.id]));
    const resumedActivation = successfulActivations[0];
    expect(resumedActivation).toMatchObject({ subjectId: thirdSubjectId, adoptionHandoffId: resumedWorker.id, status: 'started' });
    expect(childStartAttempts - activationAttempts).toBe(1);
    expect(store.getNativeTextAuthorization(resumedWorker.id)).toMatchObject({ status: 'active', grantHandoffId: resumedWorker.id });
    resumedCeoRun.dispose();
    ceoRun.dispose();
  }, 20_000);

  it('registers the discovery operations on the existing task tool and only saves pending proposals without a Native grant', async () => {
    const store = fixture();
    const agentProfile = await store.createAgent({ name: 'synthetic Agent', description: '', deliverables: '', color: '#123456', instructions: '', managerId: null });
    const card = store.saveCard({ title: 'synthetic card', projectName: 'synthetic project', responsibleAgentId: agentProfile.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'PRIVATE source prompt', cardId: card.id, agentId: agentProfile.id });
    const sessionId = 'synthetic-session'; const requestId = 'synthetic-request';
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`).run(sessionId, requestId, handoff.id);
    const current = store.getHandoff(handoff.id);
    const definitions = new Map();
    let agent;
    agent = { id: sessionId, session: { id: sessionId }, ctx: { tools: {
      modeFor: () => 'native', register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get: (name, candidate) => candidate === agent ? definitions.get(name) : undefined,
    } } };
    const scopedStore = Object.create(store);
    scopedStore.getHandoff = (id) => id === handoff.id ? store.getHandoff(id) : null;
    scopedStore.listAgentSessionUsages = () => [{ sessionId, taskId: handoff.id, requestId, employeeId: agentProfile.id, status: 'running' }];
    const service = createAgentDiscoveryProposals({ store, readApprovedScope: () => null });
    const factory = createGoalWorkflowTools({ store: scopedStore,
      goalWorkflow: { get: () => null, suggest: () => ({}), updateAsAgent: () => ({}) },
      agentDiscoveryProposals: service, agentRegistry: { get: (id) => id === sessionId ? agent : null }, defineTool: (value) => value,
      authorizeToolOperation: async () => true });
    const dispose = factory.install(agent, handoff.id, requestId);
    const definition = definitions.get('workbench_manage_goal_workflow');
    expect(definition.parameters.operation.enum).toContain('submit-topic-proposal');
    expect(definition.parameters.operation.enum).toContain('submit-github-proposal');
    const output = JSON.parse((await definition.execute({ operation: 'submit-topic-proposal', publicTopic: '独立合成主题',
      rationale: '待批建议', limitations: '未检索', adoptionAdvice: '由Owner评估' }, { agent, name: definition.name })).result);
    expect(output).toMatchObject({ status: 'submitted_for_review', searchStatus: 'pending_owner_approval', modelAuthorizationStatus: 'pending', dataAccessStatus: 'pending' });
    await expect(definition.execute({ operation: 'submit-topic-proposal', publicTopic: '独立合成主题',
      rationale: '待批建议', limitations: '未检索', adoptionAdvice: '由Owner评估', actorId: 'spoofed' }, { agent, name: definition.name }))
      .rejects.toThrow('agent-discovery-proposal-invalid');
    expect(service.readContext(current)).toMatchObject({ dataAccessStatus: 'pending_owner_approval', publishedWorks: [] });
    dispose();
  });

  it('keeps publicTopic separate from task goal and requires proposal-specific, exact synthetic approvals', async () => {
    const store = fixture();
    const agent = await store.createAgent({ name: 'synthetic Agent', description: '', deliverables: '', color: '#123456', instructions: '', managerId: null });
    const card = store.saveCard({ title: 'synthetic card', projectName: 'synthetic project', responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'PRIVATE: never search this string', cardId: card.id, agentId: agent.id });
    let networkCalls = 0;
    const publicQueries = [];
    let owner = false;
    const authorization = createPublicTopicSearchAuthorizationService({ store, isOwnerAction: () => owner });
    const issue = (topic, allowedHosts) => {
      const preview = authorization.preview({ topic, allowedHosts, ttlMinutes: 20 });
      return authorization.issue({ expectedPreviewDigest: preview.previewDigest, syntheticInputConfirmed: true, allowNetwork: true, acknowledgePossibleFees: true });
    };
    owner = true;
    const wrong = issue('different synthetic topic', ['public.example.org']);
    const right = issue('synthetic topic', ['public.example.org']);
    const githubWide = issue('synthetic repo query', ['github.com', 'example.org']);
    owner = false;
    connectSyntheticSearch(store, authorization, (request) => { networkCalls++; publicQueries.push(request.query); });
    const service = createAgentDiscoveryProposals({ store, isOwnerAction: () => owner,
      readApprovedScope: (selector) => authorization.readApprovedScope(selector) });
    const proposal = service.submit({ handoff, kind: 'topic', publicTopic: 'synthetic topic', rationale: 'fit', limitations: 'not verified', adoptionAdvice: 'review manually' });
    expect(proposal).toMatchObject({ status: 'submitted_for_review', searchStatus: 'pending_owner_approval' });
    expect(proposal.modelAuthorizationStatus).toBe('pending');
    expect(service.readContext(handoff)).not.toHaveProperty('goal');
    expect(JSON.stringify(service.readContext(handoff))).not.toContain('PRIVATE: never search this string');
    const existingCandidateId = randomUUID(); const createdAt = new Date().toISOString();
    store.db.prepare(`INSERT INTO workbench_topic_candidates (id,topic,topic_key,title,title_key,status,sources_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'pending_evaluation',?,?,?)`).run(existingCandidateId, 'synthetic topic', normalizeTopicCandidateKey('synthetic topic'),
      'SYNTHETIC RESULT SYNTHETIC TOPIC', normalizeTopicCandidateKey('SYNTHETIC RESULT SYNTHETIC TOPIC'), JSON.stringify([{ sourceType: 'synthetic', sourceTitle: 'preexisting', sourceKey: 'synthetic:existing' }]), createdAt, createdAt);
    expect(() => service.bind({ proposalId: proposal.proposalId, approvalId: wrong.approvalId })).toThrow('agent-discovery-owner-required');
    owner = true;
    expect(() => service.bind({ proposalId: proposal.proposalId, approvalId: wrong.approvalId })).toThrow('agent-discovery-approval-scope-mismatch');
    expect(networkCalls).toBe(0);
    service.bind({ proposalId: proposal.proposalId, approvalId: right.approvalId });
    const anotherSameTopic = service.submit({ handoff, kind: 'topic', publicTopic: 'synthetic topic', rationale: 'another proposal', limitations: 'not verified', adoptionAdvice: 'review manually' });
    expect(() => service.bind({ proposalId: anotherSameTopic.proposalId, approvalId: right.approvalId })).toThrow('agent-discovery-approval-already-bound');
    expect(await service.searchOnce(proposal.proposalId)).toMatchObject({ status: 'pending_evaluation' });
    expect(networkCalls).toBe(1);
    expect(service.list().find((entry) => entry.proposalId === proposal.proposalId)).toMatchObject({ proposalId: proposal.proposalId, candidateIds: [expect.any(String)] });
    const github = service.submit({ handoff, kind: 'github', publicTopic: 'synthetic repo query', rationale: 'fit', limitations: 'not verified', adoptionAdvice: 'review manually' });
    expect(() => service.bind({ proposalId: github.proposalId, approvalId: githubWide.approvalId })).toThrow('agent-discovery-approval-scope-mismatch');
    expect(networkCalls).toBe(1);
    owner = true;
    const githubStrict = issue('synthetic repo query', ['github.com']);
    service.bind({ proposalId: github.proposalId, approvalId: githubStrict.approvalId });
    const result = await service.searchOnce(github.proposalId);
    const candidateId = result.results.retrievals[0].candidateId;
    expect(result.results.retrievals[0].host).toBe('github.com');
    expect(service.readForHandoff(handoff)[0].candidates[0].candidateId).toBe(candidateId);
    expect(service.submitRecommendation({ handoff, proposalId: github.proposalId, candidateId, rationale: 'fits the current project',
      limitations: 'check maintenance manually', adoptionAdvice: 'owner review only' })).toMatchObject({ status: 'submitted_for_review' });
    expect(service.list().find((item) => item.proposalId === github.proposalId).recommendations).toHaveLength(1);
    expect(networkCalls).toBe(2);
    expect(publicQueries).toEqual(['synthetic topic', 'synthetic repo query']);
    expect(publicQueries.join('\n')).not.toContain('PRIVATE: never search this string');
  });

  it('rechecks context immediately before persistence after an async public lookup', async () => {
    const store = fixture();
    const agent = await store.createAgent({ name: 'synthetic Agent', description: '', deliverables: '', color: '#123456', instructions: '', managerId: null });
    const card = store.saveCard({ title: 'synthetic card', projectName: 'synthetic project', responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic goal', cardId: card.id, agentId: agent.id });
    let owner = true;
    const authorization = createPublicTopicSearchAuthorizationService({ store, isOwnerAction: () => owner });
    const preview = authorization.preview({ topic: 'synthetic topic', allowedHosts: ['public.example.org'], ttlMinutes: 20 });
    const scope = authorization.issue({ expectedPreviewDigest: preview.previewDigest, syntheticInputConfirmed: true, allowNetwork: true, acknowledgePossibleFees: true });
    let networkCalls = 0;
    connectSyntheticSearch(store, authorization, () => {
      networkCalls++;
      store.db.prepare('UPDATE workbench_cards SET project_name=? WHERE id=?').run('changed project', card.id);
    });
    const service = createAgentDiscoveryProposals({ store, isOwnerAction: () => owner, readApprovedScope: (selector) => authorization.readApprovedScope(selector) });
    const proposal = service.submit({ handoff, kind: 'topic', publicTopic: 'synthetic topic', rationale: 'fit', limitations: 'limits', adoptionAdvice: 'review' });
    service.bind({ proposalId: proposal.proposalId, approvalId: scope.approvalId });
    await expect(service.searchOnce(proposal.proposalId)).rejects.toThrow('public-topic-search-context-changed');
    expect(networkCalls).toBe(1);
    expect(service.list()[0].candidateIds).toEqual([]);
  });

  it('requires a separate Owner context grant and invalidates it when the account snapshot changes', async () => {
    const store = fixture();
    const agent = await store.createAgent({ name: 'synthetic Agent', description: '', deliverables: '', color: '#123456', instructions: '', managerId: null });
    const card = store.saveCard({ title: 'synthetic card', projectName: 'synthetic project', responsibleAgentId: agent.id });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'synthetic goal', cardId: card.id, agentId: agent.id });
    const sessionId = 'active-synthetic-session'; const requestId = 'active-synthetic-request';
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`).run(sessionId, requestId, handoff.id);
    const current = store.getHandoff(handoff.id);
    const snapshotDigest = createHash('sha256').update(JSON.stringify(current.snapshot), 'utf8').digest('hex');
    store.getNativeTextAuthorization = () => ({ authorizationId: 'native-auth', handoffId: handoff.id, grantHandoffId: handoff.id,
      employeeId: agent.id, snapshotDigest, status: 'active', revokedAt: null, expiresAt: 9_999_999_999_999, allowArchiveExcerpts: false });
    store.db.exec(`CREATE TABLE workbench_preview_douyin_accounts (account_identity TEXT PRIMARY KEY,card_id TEXT);
      CREATE TABLE workbench_preview_douyin_snapshots (snapshot_id TEXT PRIMARY KEY,account_identity TEXT,observed_at TEXT,works_json TEXT);`);
    store.db.prepare('INSERT INTO workbench_preview_douyin_accounts (account_identity,card_id) VALUES (?,?)').run('synthetic-account', card.id);
    const addSnapshot = (snapshotId, title) => store.db.prepare('INSERT INTO workbench_preview_douyin_snapshots (snapshot_id,account_identity,observed_at,works_json) VALUES (?,?,?,?)')
      .run(snapshotId, 'synthetic-account', snapshotId, JSON.stringify([{ workId: snapshotId, title, visibility: 'published', releaseDate: '2026-11-14' }]));
    addSnapshot('snapshot-a', 'synthetic published work');
    let owner = true; let ownerNow = 1_000_000;
    const service = createAgentDiscoveryProposals({ store, isOwnerAction: () => owner, readApprovedScope: () => null, now: () => ownerNow });
    expect(service.readContext(current)).toMatchObject({ dataAccessStatus: 'pending_owner_approval', publishedWorks: [] });
    const preview = service.previewContext(handoff.id);
    expect(preview).toMatchObject({ accountIdentity: 'synthetic-account', snapshotId: 'snapshot-a', publishedWorks: [{ title: 'synthetic published work' }] });
    service.approveContext({ handoffId: handoff.id, expectedContextDigest: preview.contextDigest, acknowledgeScope: true, ttlMinutes: 30 });
    expect(service.readContext(current)).toMatchObject({ dataAccessStatus: 'approved', publishedWorks: [{ title: 'synthetic published work' }] });
    addSnapshot('snapshot-b', 'changed published work');
    expect(service.readContext(current)).toMatchObject({ dataAccessStatus: 'pending_owner_approval', publishedWorks: [] });
    const refreshedPreview = service.previewContext(handoff.id);
    service.approveContext({ handoffId: handoff.id, expectedContextDigest: refreshedPreview.contextDigest, acknowledgeScope: true, ttlMinutes: 30 });
    ownerNow += 30 * 60_000 + 1;
    expect(service.readContext(current)).toMatchObject({ dataAccessStatus: 'pending_owner_approval', publishedWorks: [] });
    const grant = store.db.prepare('SELECT grant_id FROM workbench_agent_discovery_context_grants WHERE handoff_id=?').get(handoff.id);
    expect(service.revokeContext({ handoffId: handoff.id, grantId: grant.grant_id })).toMatchObject({ status: 'revoked' });
  });
});
