import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createOsIsolationRunner, OS_RUNNER_ID, resolveOsExecutionPlan,
  resolveOwnerGrantedProjectRoot } from '../src/host/os-isolation-runner.mjs';
import { prepareExecutionPermissionScope } from '../src/shared/execution-permissions.mjs';
import { createSyntheticMxcProviderFixture, fullSyntheticProbeOutput } from './support/mxc-fixed-provider-fixture.mjs';

const stores = [];
const temporary = [];

async function fixture() {
  const temp = fs.mkdtempSync(path.join(process.cwd(), '.os-action-proposal-'));
  const stateDir = path.join(temp, 'state');
  const projectRoot = path.join(temp, 'project');
  const work = path.join(projectRoot, 'work');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const script = path.join(work, 'fixed-action.mjs');
  fs.writeFileSync(script, 'console.log("synthetic action");\n');
  temporary.push(temp);
  const store = new WorkbenchStore(stateDir, { osExecutionPlanResolver: (scope, root) =>
    resolveOsExecutionPlan(scope, { projectRoot: root, hostPlatform: process.platform }) });
  stores.push(store);
  ensureDefaultOrganization(store);
  const card = store.saveCard({ title: '合成OS提案卡片', projectName: '合成OS提案', description: '固定合成上下文' });
  const agent = await store.createAgent({ name: '合成提案Agent', description: '只用于提案工具测试', projectName: '合成OS提案' });
  const source = store.createHandoff({ requestId: randomUUID(), goal: '分析固定合成任务并提出必要的本机动作', cardId: card.id, agentId: agent.id });
  let native = null;
  let sourceSessionId = null;
  let sourceRequestId = null;
  let initiator = null;
  let nativePromptCalls = 0;
  const catalog = { default: { provider: 'synthetic-provider', model: 'synthetic-model' }, groups: [
    { id: 'synthetic-provider', name: 'Synthetic', models: [{ id: 'synthetic-model', name: 'Synthetic Model' }] },
  ] };
  const agentRegistry = { get: (id) => initiator?.session?.id === id ? initiator : null,
    currentInitiator: () => initiator };
  const tools = new Map();
  const toolRegistry = { modeFor: () => 'native', get: (name) => tools.get(name) ?? null,
    register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name); } };
  const defineTool = (definition) => definition;
  const product = await createDesktopProduct({ store, stateDir, resolveRuntimePackage: async () => ({}),
    getModelCatalog: async () => catalog, agentRegistry, defineTool,
    resolveNativeTaskRequest: (input) => input.handoffId === source.id && input.sessionId === sourceSessionId
      && input.requestId === sourceRequestId && store.getNativeTextAuthorization(source.id)?.authorizationId === native?.authorizationId });
  const nativePreview = store.previewNativeTextAuthorization({ handoffId: source.id, provider: 'synthetic-provider', model: 'synthetic-model' });
  native = store.issueNativeTextAuthorization({ handoffId: source.id, authorizationId: randomUUID(),
    provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null },
    expectedPreviewDigest: nativePreview.previewDigest({ allowArchiveExcerpts: false }),
    snapshotDigest: nativePreview.snapshotDigest, instructionsDigest: nativePreview.instructionsDigest,
    expiresAt: Date.now() + 10 * 60_000, maxModelRequests: 1, allowArchiveExcerpts: false,
    archiveBindingId: null, archiveScopeDigest: null });
  sourceSessionId = `session-${randomUUID()}`;
  sourceRequestId = randomUUID();
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_session_id=?,execution_request_id=?,
    execution_prompt_intent_at=?,execution_prompt_intent_authorization_id=?,execution_prompt_intent_session_id=?,
    execution_prompt_intent_request_id=? WHERE id=?`).run(sourceSessionId, sourceRequestId, new Date().toISOString(),
      native.authorizationId, sourceSessionId, sourceRequestId, source.id);
  store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=1 WHERE authorization_id=?').run(native.authorizationId);
  const nativeRequestLedger = () => store.getNativeTextAuthorization(source.id).modelRequests;

  initiator = { id: sourceSessionId, session: { id: sourceSessionId }, ctx: { tools: toolRegistry } };
  const actualToolset = product.additionalAgentTools.find((item) => item?.toolName === 'workbench_propose_os_action');
  if (!actualToolset) throw new Error('os-action-proposal-toolset-not-registered');
  return { store, stateDir, projectRoot, script, source, native, sourceSessionId, sourceRequestId,
    nativeRequestLedger, nativePromptCalls: () => nativePromptCalls,
    sessionController: { async prompt() { nativePromptCalls += 1; throw new Error('unexpected-native-prompt'); } },
    agentRegistry, get initiator() { return initiator; }, set initiator(value) { initiator = value; },
    tools, product, actualToolset, catalog };
}

async function createProposal(f, { intent = '读取固定的合成检查输出', command = ['node', f.script],
  tools = ['project_files','terminal'] } = {}) {
  const pathBefore = process.env.PATH;
  process.env.PATH = path.dirname(process.execPath);
  try {
    const release = f.actualToolset.install(f.initiator, f.source.id, f.sourceRequestId);
    const definition = f.tools.get('workbench_propose_os_action');
    if (!definition) throw new Error('os-action-proposal-tool-not-registered');
    const args = { intent, command, tools, directories: ['work'], domains: [], sideEffects: ['read_only'] };
    const result = await definition.execute(args, { agent: f.initiator, name: definition.name });
    release();
    return { result, args };
  } finally { process.env.PATH = pathBefore; }
}

afterEach(() => {
  for (const store of stores.splice(0)) if (!store.closed) store.close();
  const allowedRoot = `${path.resolve(process.cwd())}${path.sep}`;
  for (const directory of temporary.splice(0)) {
    const resolved = path.resolve(directory);
    if (resolved.startsWith(allowedRoot)) fs.rmSync(resolved, { recursive: true, force: true });
  }
});

describe('Native Agent OS action proposals', () => {
  it('proposes once through the registered Native tool, then Owner approves and starts an independent child with local-only output', async () => {
    const f = await fixture();
    const { result, args } = await createProposal(f);
    const toolResult = JSON.parse(result.result);
    expect(Object.keys(toolResult).sort()).toEqual(['proposalId','status']);
    expect(toolResult.status).toBe('proposed');
    expect(JSON.stringify(toolResult)).not.toContain(f.script);
    const proposal = f.store.getOsActionProposal(toolResult.proposalId);
    expect(proposal).toMatchObject({ sourceHandoffId: f.source.id, sourceSessionId: f.sourceSessionId,
      sourceRequestId: f.sourceRequestId, status: 'proposed', childExecutionStatus: 'pending' });
    const child = f.store.getHandoff(proposal.childHandoffId);
    const permission = f.store.listExecutionPermissionRequests().find((item) => item.id === proposal.permissionRequestId);
    expect(child.execution.status).toBe('pending');
    expect(child.goal).toBe(`本机动作待Owner确认（${toolResult.proposalId}）`);
    expect(child.goal).not.toContain('读取固定的合成检查输出');
    expect(f.store.getNativeTextAuthorization(child.id)).toBeNull();
    expect(() => f.store.previewNativeTextAuthorization({ handoffId: child.id, provider: 'synthetic-provider', model: 'synthetic-model' }))
      .toThrow('os-action-child-native-authorization-forbidden');
    expect(() => f.store.issueNativeTextAuthorization({ handoffId: child.id }))
      .toThrow('os-action-child-native-authorization-forbidden');
    expect(permission.status).toBe('recorded_unverified');
    expect(child.execution.queue).toBeNull();
    expect(permission.terminalCommands[0][0]).toBe(fs.realpathSync(process.execPath));
    expect(f.store.getOsExecutionPreparedPlan(child.id)).toBeNull();

    const duplicate = await createProposal(f, args);
    expect(JSON.parse(duplicate.result.result).proposalId).toBe(toolResult.proposalId);
    expect(f.store.listOsActionProposals(f.source.id)).toHaveLength(1);
    expect(f.nativeRequestLedger()).toBe(1);
    const changed = await createProposal(f, { command: ['node', f.script, '--second-approved-variant'] });
    const changedProposalId = JSON.parse(changed.result.result).proposalId;
    expect(changedProposalId).not.toBe(toolResult.proposalId);
    expect(f.store.getOsActionProposal(changedProposalId).status).toBe('proposed');
    expect(f.store.getHandoff(f.store.getOsActionProposal(changedProposalId).childHandoffId).execution.status).toBe('pending');
    const expectedProposals = [toolResult.proposalId, changedProposalId].map((id) => f.store.getOsActionProposal(id))
      .sort((first, second) => first.createdAt.localeCompare(second.createdAt) || first.proposalId.localeCompare(second.proposalId));
    const prepare = vi.spyOn(f.store.db, 'prepare');
    try {
      expect(f.store.listOsActionProposals(f.source.id)).toEqual(expectedProposals);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(f.store.listOsActionProposals()).toEqual(expectedProposals);
      expect(f.store.listOsActionProposals('another-source')).toEqual([]);
      expect(prepare).toHaveBeenCalledTimes(3);
    } finally {
      prepare.mockRestore();
    }

    const { source } = f;
    f.store.completeHandoffExecution(source.id, f.sourceSessionId, { summary: '合成文本分析已完成', metrics: [] }, f.sourceRequestId);
    expect(f.store.getOsActionProposal(toolResult.proposalId).sourceStatus).toBe('completed');

    f.store.osExecutionPlanResolver = (scope, root) => resolveOsExecutionPlan(scope, { projectRoot: root, hostPlatform: process.platform });
    f.product.setExecutionProjectDirectoryPicker({ pick: async () => f.projectRoot });
    const Base = class { constructor(ctx) { this.ctx = ctx; } };
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
    const ownerService = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, f.store,
      { nativeExecutionReadiness: () => ({ ready: false }) }, f.product);
    const nonOwnerService = new Service({ invocation: { peer: { principal: { kind: 'agent' } } } }, f.store,
      { nativeExecutionReadiness: () => ({ ready: false }) }, f.product);
    await expect(nonOwnerService.invokeProductAction({ method: 'approveExecutionPermissionRequest', args: [{
      handoffId: child.id, permissionRequestId: permission.id, confirmed: true,
    }] })).rejects.toThrow('owner-required');
    const selection = (await ownerService.invokeProductAction({ method: 'chooseExecutionProjectRoot', args: [{
      handoffId: child.id, permissionRequestId: permission.id,
    }] })).value;
    const preview = (await ownerService.invokeProductAction({ method: 'previewExecutionPermissionApproval', args: [{
      handoffId: child.id, permissionRequestId: permission.id, selectionId: selection.selectionId,
    }] })).value;
    expect(preview.command.argv[0]).toBe(fs.realpathSync(process.execPath));
    expect(preview.scope.terminalCommands[0][0]).toBe(fs.realpathSync(process.execPath));
    const approval = {
      handoffId: child.id, permissionRequestId: permission.id, selectionId: selection.selectionId,
      expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, confirmed: true,
    };
    const approve = (input) => ownerService.invokeProductAction({ method: 'approveExecutionPermissionRequest', args: [input] });
    const grant = (await approve(approval)).value;
    expect(grant.status).toBe('active');
    expect((await approve(approval)).value).toMatchObject({ grantId: grant.grantId, createdAt: grant.createdAt });
    await expect(approve({ ...approval, expiresAt: approval.expiresAt + 1 })).rejects.toThrow('execution-permission-approval-replay-mismatch');
    expect(f.store.getOsActionProposal(toolResult.proposalId).status).toBe('approved');
    expect(f.store.listOsActionProposals(f.source.id)).toContainEqual(f.store.getOsActionProposal(toolResult.proposalId));

    const fakeProcess = { standardOutput: Readable.from(['LOCAL_ONLY_MARKER\n']),
      standardError: Readable.from(['LOCAL_ERROR_MARKER\n']), warnings: [],
      wait: async () => ({ exitCode: 0, timedOut: false }), kill() {}, dispose() {} };
    const providerFixture = await createSyntheticMxcProviderFixture({ baseDir: f.stateDir, processHandle: fakeProcess });
    const runner = createOsIsolationRunner({ hostPlatform: process.platform, resolveProjectRoot: async (id, _dirs, proof) =>
      resolveOwnerGrantedProjectRoot(f.store, id, proof),
      provider: providerFixture.provider,
      assertCurrentAuthorization: (context) => context?.phase === 'probe'
        ? f.store.getOsExecutionPreparedPlan(context.handoffId)
        : f.store.assertExecutionIsolation(context),
      recordLocalReceipt: (receipt) => f.store.recordOsActionLocalReceipt(receipt) });
    f.store.getOsExecutionEnvironmentEvidence = (planDigest) => runner.getEnvironmentEvidence(planDigest);
    const executor = new HandoffExecutor({ store: f.store, sessionController: f.sessionController, scopedRunners: { [OS_RUNNER_ID]: runner }, cwd: f.projectRoot });
    ownerService.executor = executor;
    expect(() => f.store.previewNativeTextAuthorization({ handoffId: child.id, provider: 'synthetic-provider', model: 'synthetic-model' }))
      .toThrow('os-action-child-native-authorization-forbidden');
    expect(() => f.store.issueNativeTextAuthorization({ handoffId: child.id }))
      .toThrow('os-action-child-native-authorization-forbidden');
    const getPreparedPlan = f.store.getOsExecutionPreparedPlan;
    f.store.getOsExecutionPreparedPlan = () => null;
    expect(() => executor.start(child.id)).toThrow('os-execution-plan-unavailable-no-native-fallback');
    f.store.getOsExecutionPreparedPlan = getPreparedPlan;
    f.store.db.prepare('UPDATE workbench_execution_permission_grants SET expires_at=? WHERE grant_id=?').run(Date.now() - 1, grant.grantId);
    expect(f.store.getOsExecutionPreparedPlan(child.id)).toBeNull();
    expect(() => executor.start(child.id)).toThrow('os-execution-plan-unavailable-no-native-fallback');
    f.store.db.prepare('UPDATE workbench_execution_permission_grants SET expires_at=? WHERE grant_id=?').run(grant.expiresAt, grant.grantId);
    expect(f.nativePromptCalls()).toBe(0);
    await Promise.all([ownerService.executeHandoff(child.id), ownerService.executeHandoff(child.id)]);
    await executor.watches.get(child.id)?.promise;
    await ownerService.executeHandoff(child.id);
    expect(providerFixture.calls.rawSpawnCount).toBe(1);
    expect(providerFixture.calls.probeCount).toBe(1);
    expect(providerFixture.calls.rawSpawnCount).toBe(1);
    expect(providerFixture.calls.spawnExperimental).toBe(false);
    expect(providerFixture.calls.spawnRequest.fallback.allowDaclMutation).toBe(false);
    const completed = f.store.getHandoff(child.id);
    expect(completed.execution.status).toBe('completed');
    expect(f.store.listOsActionProposals(f.source.id)).toContainEqual(expect.objectContaining({
      proposalId: toolResult.proposalId, status: 'completed', sourceStatus: 'completed',
    }));
    expect(completed.execution.result.summary).not.toContain('LOCAL_ONLY_MARKER');
    expect(completed.execution.result.summary).not.toContain('LOCAL_ERROR_MARKER');
    expect(completed.execution.result.summary).not.toContain(f.script);
    const ownerReceipt = await ownerService.invokeProductAction({ method: 'getOsExecutionLocalReceipt', args: [child.id] });
    expect(ownerReceipt.value).toMatchObject({ handoffId: child.id, status: 'completed', exitCode: 0 });
    expect(ownerReceipt.value.stdout).toContain('LOCAL_ONLY_MARKER');
    expect(ownerReceipt.value.stderr).toContain('LOCAL_ERROR_MARKER');
    expect(f.nativeRequestLedger()).toBe(1);
    expect(f.nativePromptCalls()).toBe(0);
    expect(JSON.stringify(f.store.listOsActionProposals(f.source.id))).not.toContain(f.script);
    expect(JSON.stringify(f.store.getHandoff(child.id))).not.toContain('LOCAL_ONLY_MARKER');
    const ownerWorkspace = await ownerService.getWorkspace();
    expect(JSON.stringify(ownerWorkspace)).not.toContain('LOCAL_ONLY_MARKER');
    expect(ownerWorkspace.executionPermissionRequests.find((item) => item.id === permission.id).terminalCommands[0][1]).toBe(f.script);
    const bridgeWorkspace = await ownerService.invokeBrowserBridge('getWorkspace', []);
    expect(JSON.stringify(bridgeWorkspace)).not.toContain('LOCAL_ONLY_MARKER');
    expect(bridgeWorkspace.executionPermissionRequests.find((item) => item.id === permission.id).terminalCommands[0][1]).toBe(f.script);
    await expect(nonOwnerService.getWorkspace()).rejects.toThrow('owner-required');
    await expect(nonOwnerService.invokeProductAction({ method: 'getOsExecutionLocalReceipt', args: [child.id] }))
      .rejects.toThrow('owner-required');
    await f.product.close();
  }, 20_000);

  it('rejects untrusted Agent identity and client-supplied approval fields', async () => {
    const f = await fixture();
    const tool = f.actualToolset;
    const release = tool.install(f.initiator, f.source.id, f.sourceRequestId);
    const definition = f.tools.get('workbench_propose_os_action');
    const input = { intent: '读取固定的合成检查输出', command: ['node', f.script], tools: ['terminal','project_files'],
      directories: ['work'], domains: [], sideEffects: ['read_only'] };
    const outsider = { id: 'outsider', session: { id: 'outsider' }, ctx: { tools: f.tools } };
    await expect(definition.execute(input, { agent: outsider, name: definition.name })).rejects.toThrow('os-action-proposal-tool-not-authorized');
    await expect(definition.execute({ ...input, approved: true }, { agent: f.initiator, name: definition.name }))
      .rejects.toThrow();
    release();
    expect(() => tool.install(f.initiator, f.source.id, randomUUID())).toThrow('os-action-proposal-source-unavailable');
    expect(f.store.listOsActionProposals()).toHaveLength(0);
    await f.product.close();
  });

  it('rejects revoked or expired source Native grants before recording a proposal', async () => {
    const revoked = await fixture();
    const revokedTool = revoked.actualToolset;
    const release = revokedTool.install(revoked.initiator, revoked.source.id, revoked.sourceRequestId);
    const revokedDefinition = revoked.tools.get('workbench_propose_os_action');
    revoked.store.revokeNativeTextAuthorization(revoked.source.id, revoked.native.authorizationId);
    await expect(revokedDefinition.execute({ intent: '固定合成动作', command: ['node', revoked.script],
      tools: ['terminal'], directories: ['work'], domains: [], sideEffects: ['read_only'] },
    { agent: revoked.initiator, name: revokedDefinition.name })).rejects.toThrow('os-action-source-native-authorization-stale');
    release();
    expect(revoked.store.listOsActionProposals()).toHaveLength(0);

    const expired = await fixture();
    expired.store.db.prepare('UPDATE workbench_native_text_authorizations SET expires_at=? WHERE authorization_id=?')
      .run(Date.now() - 1, expired.native.authorizationId);
    expect(() => expired.actualToolset.install(expired.initiator, expired.source.id, expired.sourceRequestId))
      .toThrow('os-action-proposal-source-unavailable');
    expect(expired.store.listOsActionProposals()).toHaveLength(0);
  });

  it('keeps an existing Owner OS run local receipt without requiring a proposal row', async () => {
    const f = await fixture();
    const handoffRequestId = randomUUID();
    const sessionId = `legacy-os-${randomUUID()}`;
    const legacy = f.store.createHandoff({ requestId: handoffRequestId, goal: '已由Owner单独批准的本机任务',
      cardId: f.source.cardId, agentId: f.source.agentId });
    const permission = f.store.createExecutionPermissionRequest({ handoffId: legacy.id, tools: ['project_files', 'terminal'],
      terminalCommands: [[process.execPath, f.script]], directories: ['work'], domains: [], sideEffects: ['read_only'] });
    const preview = f.store.getExecutionPermissionApprovalPreview({ handoffId: legacy.id,
      permissionRequestId: permission.id, projectRoot: f.projectRoot });
    const grant = f.store.approveExecutionPermissionRequest({ handoffId: legacy.id, permissionRequestId: permission.id,
      projectRoot: f.projectRoot, expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, confirmed: true });
    expect(() => f.store.previewNativeTextAuthorization({ handoffId: legacy.id, provider: 'synthetic-provider', model: 'synthetic-model' }))
      .toThrow('os-execution-native-authorization-conflict');
    expect(() => f.store.issueNativeTextAuthorization({ handoffId: legacy.id }))
      .toThrow('os-execution-native-authorization-conflict');
    const planResolver = f.store.osExecutionPlanResolver;
    f.store.osExecutionPlanResolver = null;
    const executor = new HandoffExecutor({ store: f.store, sessionController: f.sessionController,
      scopedRunners: { [OS_RUNNER_ID]: {} }, cwd: f.projectRoot });
    expect(() => executor.start(legacy.id)).toThrow('os-execution-plan-unavailable-no-native-fallback');
    expect(f.nativePromptCalls()).toBe(0);
    f.store.osExecutionPlanResolver = planResolver;
    f.store.revokeExecutionPermissionGrant({ handoffId: legacy.id, permissionRequestId: permission.id,
      grantId: grant.grantId, confirmed: true });
    expect(f.store.previewNativeTextAuthorization({ handoffId: legacy.id, provider: 'synthetic-provider', model: 'synthetic-model' }))
      .toMatchObject({ handoffId: legacy.id });
    f.store.db.prepare(`UPDATE workbench_handoffs SET execution_status='starting',execution_request_id=?,execution_session_id=? WHERE id=?`)
      .run(handoffRequestId, sessionId, legacy.id);
    f.store.bindExecutionSource(legacy.id, handoffRequestId, sessionId, OS_RUNNER_ID);
    f.store.markHandoffRunning(legacy.id);
    const stdout = 'x'.repeat(5500);
    const receipt = f.store.recordOsActionLocalReceipt({ childHandoffId: legacy.id, requestId: handoffRequestId,
      sessionId, status: 'completed', exitCode: 0, stdout, stderr: '' });
    expect(receipt.proposalId).toBeNull();
    expect(f.store.getOsExecutionLocalReceipt(legacy.id).stdout).toBe(stdout);
    expect(f.store.getOsExecutionLocalReceipt(legacy.id).sessionId).toBe(sessionId);
    expect(() => f.store.recordOsActionLocalReceipt({ childHandoffId: legacy.id, requestId: handoffRequestId,
      sessionId: 'another-session', status: 'completed', exitCode: 0 })).toThrow('os-action-local-receipt-binding-invalid');
    expect(f.store.inspectOsExecutionLocalReceipt(legacy.id, handoffRequestId, sessionId)).toEqual({ handoffId: legacy.id,
      requestId: handoffRequestId, sessionId, receiptId: receipt.receiptId, status: 'completed', createdAt: expect.any(String) });
    const nextRequestId = randomUUID();
    f.store.db.prepare('UPDATE workbench_handoffs SET execution_request_id=? WHERE id=?').run(nextRequestId, legacy.id);
    expect(f.store.getOsExecutionLocalReceipt(legacy.id)).toBeNull();
    expect(f.store.inspectOsExecutionLocalReceipt(legacy.id, handoffRequestId, sessionId)).toBeNull();
    expect(f.store.inspectOsExecutionLocalReceipt(legacy.id, nextRequestId, sessionId)).toMatchObject({
      handoffId: legacy.id, requestId: nextRequestId, sessionId, status: 'unrecorded', receiptId: null,
    });
  });

  it('allows only the bound continuation executor role through the real Native tool gate', async () => {
    const f = await fixture();
    const grantId = randomUUID();
    const now = new Date().toISOString();
    f.store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
      (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,dispatches,max_model_requests,model_requests,status,reason,created_at,updated_at)
      VALUES (?,?,?,'{}',?,2,1,5,1,'active',NULL,?,?)`).run(grantId, f.source.id, 'test-plan', Date.now() + 60_000, now, now);
    f.store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_tasks
      (request_id,handoff_id,root_handoff_id,grant_id,step_id,attempt,role,agent_id,authorization_id,status)
      VALUES (?,?,?,?,?,1,?,?,?,'running')`).run(f.sourceRequestId, f.source.id, f.source.id, grantId, 'test-step', 'executor', f.source.agentId, f.native.authorizationId);
    const originalValidator = f.store.isGoalWorkflowContinuationTaskValid;
    f.store.isGoalWorkflowContinuationTaskValid = () => true;
    try {
      const proposed = await createProposal(f);
      expect(JSON.parse(proposed.result.result).status).toBe('proposed');
    } finally {
      f.store.isGoalWorkflowContinuationTaskValid = originalValidator;
    }
    const reviewer = await fixture();
    const reviewerGrantId = randomUUID();
    reviewer.store.db.prepare(`INSERT INTO workbench_goal_workflow_continuations
      (grant_id,root_handoff_id,plan_digest,policy_json,expires_at,max_dispatches,dispatches,max_model_requests,model_requests,status,reason,created_at,updated_at)
      VALUES (?,?,?,'{}',?,2,1,5,1,'active',NULL,?,?)`).run(reviewerGrantId, reviewer.source.id, 'test-plan', Date.now() + 60_000, now, now);
    reviewer.store.db.prepare(`INSERT INTO workbench_goal_workflow_continuation_tasks
      (request_id,handoff_id,root_handoff_id,grant_id,step_id,attempt,role,agent_id,authorization_id,status)
      VALUES (?,?,?,?,?,1,?,?,?,'running')`).run(reviewer.sourceRequestId, reviewer.source.id, reviewer.source.id, reviewerGrantId, 'test-step', 'reviewer', reviewer.source.agentId, reviewer.native.authorizationId);
    const reviewerValidator = reviewer.store.isGoalWorkflowContinuationTaskValid;
    reviewer.store.isGoalWorkflowContinuationTaskValid = () => true;
    try {
      await expect(createProposal(reviewer)).rejects.toThrow('os-action-proposal-operation-not-authorized');
      expect(reviewer.store.listOsActionProposals()).toHaveLength(0);
    } finally {
      reviewer.store.isGoalWorkflowContinuationTaskValid = reviewerValidator;
    }
  });

  it('does not raw-spawn when the OS grant is revoked or its approved script changes during real provider probe import', async () => {
    for (const mutation of ['revoke-grant', 'change-approved-script']) {
      const f = await fixture();
      const { result } = await createProposal(f);
      const proposal = f.store.getOsActionProposal(JSON.parse(result.result).proposalId);
      const child = f.store.getHandoff(proposal.childHandoffId);
      const permission = f.store.listExecutionPermissionRequests().find((item) => item.id === proposal.permissionRequestId);
      f.store.completeHandoffExecution(f.source.id, f.sourceSessionId, { summary: 'synthetic analysis complete', metrics: [] }, f.sourceRequestId);

      f.product.setExecutionProjectDirectoryPicker({ pick: async () => f.projectRoot });
      const Base = class { constructor(ctx) { this.ctx = ctx; } };
      const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: Base });
      const ownerService = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, f.store,
        { nativeExecutionReadiness: () => ({ ready: false }) }, f.product);
      const selection = (await ownerService.invokeProductAction({ method: 'chooseExecutionProjectRoot', args: [{
        handoffId: child.id, permissionRequestId: permission.id,
      }] })).value;
      const preview = (await ownerService.invokeProductAction({ method: 'previewExecutionPermissionApproval', args: [{
        handoffId: child.id, permissionRequestId: permission.id, selectionId: selection.selectionId,
      }] })).value;
      const grant = (await ownerService.invokeProductAction({ method: 'approveExecutionPermissionRequest', args: [{
        handoffId: child.id, permissionRequestId: permission.id, selectionId: selection.selectionId,
        expectedPreviewDigest: preview.previewDigest, expiresAt: Date.now() + 60_000, confirmed: true,
      }] })).value;

      let enterProbe;
      let releaseProbe;
      const probeEntered = new Promise((resolve) => { enterProbe = resolve; });
      const probeGate = new Promise((resolve) => { releaseProbe = resolve; });
      const providerFixture = await createSyntheticMxcProviderFixture({ baseDir: f.stateDir,
        importModuleOverride: async (url, calls, processHandle) => {
          const file = new URL(url).pathname;
          if (file.endsWith('/probe.js')) {
            enterProbe();
            await probeGate;
            return { readProbeJson(value) { calls.probeCount += 1; calls.probeJson = value; return JSON.stringify(fullSyntheticProbeOutput()); } };
          }
          if (file.endsWith('/streaming.js')) return { spawnBindingSandboxProcess(request, experimental) {
            calls.rawSpawnCount += 1; calls.spawnRequest = request; calls.spawnExperimental = experimental; return processHandle;
          } };
          throw new Error('unexpected-synthetic-module');
        } });
      const runner = createOsIsolationRunner({ hostPlatform: process.platform,
        resolveProjectRoot: async (id, _dirs, proof) => resolveOwnerGrantedProjectRoot(f.store, id, proof),
        provider: providerFixture.provider,
        assertCurrentAuthorization: (context) => context?.phase === 'probe'
          ? f.store.getOsExecutionPreparedPlan(context.handoffId) : f.store.assertExecutionIsolation(context),
        recordLocalReceipt: (receipt) => f.store.recordOsActionLocalReceipt(receipt) });
      f.store.getOsExecutionEnvironmentEvidence = (planDigest) => runner.getEnvironmentEvidence(planDigest);
      const executor = new HandoffExecutor({ store: f.store, sessionController: f.sessionController,
        scopedRunners: { [OS_RUNNER_ID]: runner }, cwd: f.projectRoot });
      ownerService.executor = executor;
      const started = ownerService.executeHandoff(child.id).then(() => ({ ok: true }), (error) => ({ error }));
      let waitTimer;
      try {
        await Promise.race([probeEntered, new Promise((_, reject) => { waitTimer = setTimeout(() => reject(new Error('probe-import-timeout')), 8000); })]);
        if (mutation === 'revoke-grant') {
          f.store.revokeExecutionPermissionGrant({ handoffId: child.id, permissionRequestId: permission.id,
            grantId: grant.grantId, confirmed: true });
        } else fs.writeFileSync(f.script, 'console.log("approved script changed");\n');
      } finally {
        clearTimeout(waitTimer);
        releaseProbe();
      }
      const outcome = await started;
      expect(outcome.error).toBeTruthy();
      expect(providerFixture.calls.imports).toHaveLength(2, 'both fixed raw modules reached the controlled import boundary');
      expect(providerFixture.calls.probeCount).toBe(0, 'authorization and approved script are rechecked before raw probe invocation');
      expect(providerFixture.calls.rawSpawnCount).toBe(0);
      expect(f.nativePromptCalls()).toBe(0);
      await f.product.close();
    }
  });
});
