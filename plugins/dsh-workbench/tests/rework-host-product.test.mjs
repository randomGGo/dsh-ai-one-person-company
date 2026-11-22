import { createReworkUiController } from '../src/client/rework-ui-model.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { createRecoveredReviewRework, createRecoveredReviewReworkApproval, createRecoveredReviewReworkRevocation, createRecoveredReviewReworkStartValidation, createRecoveredReviewReworkReservation, createRecoveredReviewReworkActivationPreview, createRecoveredReviewReworkActivation } from '../src/host/recovered-review-rework.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createGoalWorkflowService, goalWorkflowRequestIdFor } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { createDshNativeSessionSettings } from '../src/host/dsh-session-settings.mjs';
import { createNativeDshFileToolAccess } from '../src/host/native-dsh-file-tools.mjs';
import { createWorkflowFileDeliveryInspector } from '../src/host/workflow-file-delivery.mjs';

const products=[];
const directories = [], stores = [], schedulers = [], controllers=[];
afterEach(async () => {
  vi.restoreAllMocks();
  for(const product of products.splice(0)) await product.close();
  for(const controller of controllers.splice(0)) await controller.close();
  for (const scheduler of schedulers.splice(0)) { scheduler.close(); await scheduler.idle(); }
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  // SQLite fixtures are synchronous; yield once so long suites can flush Vitest worker RPC.
  await new Promise((resolve) => setImmediate(resolve));
});
const route = { provider: 'synthetic-provider', model: 'synthetic-model', modelSelection: { source: 'dsh-default', selection: null } };

async function fixture(twoSteps=false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-review-recovery-'));
  directories.push(directory);
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'result.mjs'), 'export const answer = 42;');
  let store = new WorkbenchStore(path.join(directory, 'state'));
  stores.push(store);
  ensureDefaultOrganization(store);
  store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT NOT NULL, rel_path TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(card_id, rel_path))');
  let card = store.saveCard({ title: '合成恢复卡', projectName: '恢复隔离项目' });
  const worker = await store.createAgent({ name: '合成执行者', projectName: '恢复隔离项目' });
  const reviewer = await store.createAgent({ name: '合成独立审核者', projectName: '恢复隔离项目' });
  card = store.saveCard({ ...card, responsibleAgentId: worker.id });
  const root = store.createHandoff({ requestId: randomUUID(), goal: '合成文件交付', cardId: card.id, agentId: worker.id });
  let inspector=({ requiredFiles }) => ({status:'present',files:requiredFiles.map(file=>({path:file,status:'present',size:fs.statSync(path.join(workspace,file)).size}))});
  const makeWorkflow = () => createGoalWorkflowService(store, { inspectFileDelivery: (input)=>inspector(input),
    resolveAgentContext: ({ handoff, parentHandoff, step }) => ({
    actorId: handoff.agentId, sessionId: handoff.execution.sessionId, requestId: handoff.execution.requestId,
    taskId: handoff.id, handoffId: handoff.id, role: 'reviewer', projectName: '恢复隔离项目',
    parentHandoffId: parentHandoff.id, stepId: step.id, attempt: step.attempt, resultDigest: step.attempts.at(-1).resultDigest,
  }) });
  let workflow = makeWorkflow();
  const planned = workflow.update({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized', steps: [{ title: '提交合成文件', acceptance: '文件可读', requiredFiles: ['result.mjs'] },...(twoSteps?[{title:'保持未派发',acceptance:'不得触发第二步'}]:[])] });
  const stepId = planned.steps[0].id;
  const deps = {
    isOwnerAction: () => true, workspaceMatches: () => true, resolveRoute: async () => route,
    issueNativeAuthorization: vi.fn(async ({ handoff, grant, participant, goalWorkflowStage }) => {
      const preview = store.previewNativeTextAuthorization({ handoffId: handoff.id, provider: participant.provider,
        model: participant.model, allowDshFileTools: true, goalWorkflowStage });
      return store.issueNativeTextAuthorization({ handoffId: handoff.id, authorizationId: randomUUID(),
        provider: participant.provider, model: participant.model, modelSelection: preview.modelSelection,
        expectedPreviewDigest: preview.previewDigest({ allowArchiveExcerpts: false, allowDshFileTools: true }),
        expiresAt: grant.expiresAt, maxModelRequests: grant.maxModelRequests,
        allowArchiveExcerpts: false, allowDshFileTools: true,
        snapshotDigest: preview.snapshotDigest, instructionsDigest: preview.instructionsDigest, goalWorkflowStage });
    }),
    startHandoff: vi.fn(async (id) => {
      const task = store.db.prepare('SELECT request_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id);
      store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?`)
        .run(`synthetic-session-${id}`, task.request_id, id);
      store.db.prepare('UPDATE workbench_handoffs SET execution_prompt_intent_at=?, execution_prompt_intent_authorization_id=?, execution_prompt_intent_session_id=execution_session_id, execution_prompt_intent_request_id=execution_request_id WHERE id=?').run(new Date().toISOString(), store.getNativeTextAuthorization(id).authorizationId, id);
    }),
  };
  const continuation = createGoalWorkflowContinuation({ store, workflow, ...deps });
  const selection = { workspaceId: 'synthetic-workspace', workspacePath: workspace, workspaceCanonicalPath: fs.realpathSync.native(workspace),
    permissionPreset: 'workspace-write', presetSpec: { sandbox: 'workspace-write', approval: 'ask' } };
  const assigned = { assigneeAgentIds: Object.fromEntries(planned.steps.map(s=>[s.id,worker.id])), reviewerAgentIds: Object.fromEntries(planned.steps.map(s=>[s.id,reviewer.id])), fileTools: selection };
  const originalPreview = await continuation.preview(root.id, assigned);
  await continuation.issue({ handoffId: root.id, ...assigned, expectedPreviewDigest: originalPreview.previewDigest,
    expiresAt: Date.now() + 3_600_000, maxModelRequests: 16, maxDispatches: 2 });
  const childId = workflow.get(root.id).steps[0].childHandoffId;
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?`)
    .run(JSON.stringify({ summary: '合成文件已提交', metrics: [] }), childId);
  await continuation.onTerminal(childId, { reliableTerminal: true });
  const oldReviewId = workflow.get(root.id).steps[0].reviewAssignment.handoffId;
  store.db.prepare(`UPDATE workbench_handoffs SET execution_status='failed' WHERE id=?`).run(oldReviewId);
  store.db.prepare(`INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'done',?)`).run(oldReviewId, new Date().toISOString());
  await continuation.onTerminal(oldReviewId, { reliableTerminal: true });
  const oldGrantId = continuation.get(root.id).grantId;
  store.db.prepare('UPDATE workbench_goal_workflow_continuations SET model_requests=9,max_dispatches=4 WHERE grant_id=?').run(oldGrantId);
  for (const [id, usage] of [[childId, 5], [oldReviewId, 4]]) {
    store.db.prepare('UPDATE workbench_native_text_authorizations SET model_requests=? WHERE handoff_id=?').run(usage, id);
    store.revokeNativeTextAuthorization(id, store.getNativeTextAuthorization(id).authorizationId);
  }
  deps.startHandoff.mockClear(); deps.issueNativeAuthorization.mockClear();
  const recovery = continuation.failedReviewRecovery;
  const input = { handoffId: root.id, stepId };
  const f = { store, workflow, continuation, recovery, deps, input, root, stepId, childId, oldReviewId, oldGrantId, reviewer, workspace };
  f.setInspector=(value)=>{inspector=value;};
  f.reopen = async () => {
    for (const scheduler of schedulers.splice(0)) { scheduler.close(); await scheduler.idle(); }
    store.close(); stores.splice(stores.indexOf(store), 1);
    store = new WorkbenchStore(path.join(directory, 'state')); stores.push(store);
    workflow = makeWorkflow();
    const next = createGoalWorkflowContinuation({ store, workflow, ...deps });
    Object.assign(f, { store, workflow, continuation: next, recovery: next.failedReviewRecovery });
    deps.startHandoff.mockClear(); deps.issueNativeAuthorization.mockClear();
  };
  return f;
}
const approval = async (f) => {
  const preview = await f.recovery.preview(f.input);
  const input = { ...f.input, expectedPreviewDigest: preview.previewDigest, maxModelRequests: 4, expiresAt: Date.now() + 60_000 };
  return { preview, input, approved: await f.recovery.approve(input) };
};

async function completedRework(twoSteps=false) {
  const f = await fixture(twoSteps); const { approved } = await approval(f);
  await f.recovery.start({ recoveryId: approved.recoveryId });
  const step = f.workflow.get(f.root.id).steps[0];
  f.workflow.updateAsAgent({ handoffId: f.root.id, stepId: step.id, action: 'review', decision: 'rework',
    note: '合成明确返工', attempt: step.attempt, resultDigest: step.attempts.at(-1).resultDigest,
    checks: step.acceptanceItems.map((item) => ({ itemId: item.id, status: 'rework', evidence: '合成缺口' })),
  }, approved.handoffId);
  f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed',execution_result_json=? WHERE id=?")
    .run(JSON.stringify({ summary: '合成返工审核完成', metrics: [] }), approved.handoffId);
  f.store.db.prepare("INSERT INTO workbench_execution_queue (handoff_id,state,requested_at) VALUES (?,'done',?)").run(approved.handoffId, new Date().toISOString());
  await f.continuation.onTerminal(approved.handoffId, { reliableTerminal: true });
  f.store.revokeNativeTextAuthorization(approved.handoffId, f.store.getNativeTextAuthorization(approved.handoffId).authorizationId);
  f.previewService = createRecoveredReviewRework({ store: f.store, workflow: f.workflow, ...f.deps });
  return Object.assign(f, { approved });
}


async function productFixture(){
 const f=await completedRework();let changed=false;
 const settings={matches:s=>s.workspaceCanonicalPath===fs.realpathSync.native(f.workspace),verify:({selection})=>selection.workspaceCanonicalPath===fs.realpathSync.native(f.workspace)};
 const product=await createDesktopProduct({store:f.store,stateDir:path.dirname(f.store.databasePath),nativeSessionSettings:settings,
  resolveNativeTaskRequest:({handoffId,sessionId,requestId})=>{const h=f.store.getHandoff(handoffId);return h?.execution.sessionId===sessionId&&h.execution.requestId===requestId;},
  getModelCatalog:async()=>({default:{provider:route.provider,model:changed?'changed-model':route.model},groups:[{id:route.provider,name:route.provider,models:[{id:route.model,name:route.model},{id:'changed-model',name:'changed'}]}]})});
 products.push(product);
 class RemoteBase{constructor(ctx){this.ctx=ctx;}}
 const Service=createWorkbenchRemoteService({Remote:()=>()=>{},TypertRemoteService:RemoteBase});
 const owner=new Service({invocation:{peer:{principal:{kind:'owner'}}}},f.store,null,product);
 const guest=new Service({invocation:{peer:{principal:{kind:'guest'}}}},f.store,null,product);
 const call=async(method,input)=>(await owner.invokeProductAction({method,args:[input]})).value;
 return Object.assign(f,{product,owner,guest,call,changeRoute:()=>{changed=true;}});
}
async function reserve(f){
 const p=await f.call('previewRecoveredReviewRework',f.input);
 const receipt=await f.call('approveRecoveredReviewRework',{...f.input,requestId:randomUUID(),expectedPreviewDigest:p.previewDigest,executorModelRequests:1,reviewerModelRequests:1,expiresAt:Date.now()+60000});
 const reservation=await f.call('reserveRecoveredReviewRework',{receiptId:receipt.receiptId});
 const preview=await f.call('previewRecoveredReviewReworkActivation',{receiptId:receipt.receiptId});
 return Object.assign(f,{receipt,reservation,preview,start:()=>f.call('activateRecoveredReviewRework',{receiptId:receipt.receiptId,expectedActivationPreviewDigest:preview.activationPreviewDigest,confirmed:true})});
}
const tick=()=>new Promise(r=>setImmediate(r));
async function waitFor(test){for(let i=0;i<100;i++){if(test())return;await tick();}throw Error('synthetic-wait-timeout');}
describe('Owner Host recovered rework product wiring',()=>{
 it('recovers an approval committed to real SQLite after its response is lost, without another write',async()=>{
  const f=await productFixture();let approvals=0;
  const api={
   getRecoveredReviewReworkState:input=>f.call('getRecoveredReviewReworkState',input),
   previewRecoveredReviewRework:input=>f.call('previewRecoveredReviewRework',input),
   approveRecoveredReviewRework:async input=>{approvals++;await f.call('approveRecoveredReviewRework',input);throw new Error('synthetic response lost after commit');},
  };
  const ui=createReworkUiController({api,...f.input,onChange:()=>{}});
  await ui.refresh();await ui.preview();await ui.approve({executor:1,reviewer:1,minutes:1,confirmed:true});
  expect(ui.getState().unknown).toBe(true);
  expect(f.store.db.prepare('SELECT count(*) AS n FROM workbench_recovered_review_rework_approvals').get().n).toBe(1);
  await ui.approve({executor:1,reviewer:1,minutes:1,confirmed:true});expect(approvals).toBe(1);
  await ui.refresh();expect(ui.getState().receipt.status).toBe('approval-only');
  const before=f.store.db.prepare('SELECT total_changes() AS n').get().n;
  expect(await f.call('getRecoveredReviewReworkState',{...f.input,handoffId:'unrelated-root'})).toEqual({receipt:null});
  expect(await f.call('getRecoveredReviewReworkState',{...f.input,stepId:'unrelated-step'})).toEqual({receipt:null});
  expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(before);
  const reopened=createReworkUiController({api,...f.input,onChange:()=>{}});await reopened.refresh();
  expect(reopened.getState().receipt.receiptId).toBe(ui.getState().receipt.receiptId);
  expect(reopened.getState().activationPreview).toBeNull();expect(approvals).toBe(1);ui.dispose();reopened.dispose();
 });

 it('reads durable Owner-only UI state without creating receipts, tasks or grants',async()=>{
  const f=await productFixture();
  const before=f.store.db.prepare('SELECT total_changes() AS count').get().count;
  const stepIds=[f.input.stepId, ...Array.from({length:11},(_,index)=>`unused-step-${index}`)];
  const batchInput={handoffId:f.input.handoffId,stepIds};
  expect(await f.call('getRecoveredReviewReworkState',f.input)).toEqual({receipt:null});
  expect(await f.call('getRecoveredReviewReworkStates',batchInput)).toEqual({states:stepIds.map(stepId=>({stepId,receipt:null}))});
  expect(f.store.db.prepare('SELECT total_changes() AS count').get().count).toBe(before);
  await expect(f.guest.invokeProductAction({method:'getRecoveredReviewReworkState',args:[f.input]})).rejects.toThrow('owner-required');
  await expect(f.guest.invokeProductAction({method:'getRecoveredReviewReworkStates',args:[batchInput]})).rejects.toThrow('owner-required');
  expect(()=>f.product.actions.getRecoveredReviewReworkState(f.input)).toThrow('owner-required');
  expect(()=>f.product.actions.getRecoveredReviewReworkStates(batchInput)).toThrow('owner-required');
  await expect(f.call('getRecoveredReviewReworkState',{...f.input,receiptId:'injected'})).rejects.toThrow('input-invalid');
  for (const input of [{...batchInput,stepIds:[f.input.stepId,f.input.stepId]}, {...batchInput,stepIds:[]},
   {...batchInput,stepIds:[...stepIds,'extra-step']}, {...batchInput,stepId:f.input.stepId}]) {
   await expect(f.call('getRecoveredReviewReworkStates',input)).rejects.toThrow('input-invalid');
  }
  await reserve(f);
  const count=f.store.db.prepare('SELECT total_changes() AS count').get().count;
  const state=await f.call('getRecoveredReviewReworkState',f.input);
  expect(state.receipt).toMatchObject({receiptId:f.receipt.receiptId,status:'reserved_not_activated',executorUsed:0,reviewerUsed:0,tasks:[]});
  const prepare=vi.spyOn(f.store.db,'prepare');
  try {
   expect(await f.call('getRecoveredReviewReworkStates',batchInput)).toEqual({states:stepIds.map(stepId=>({
    stepId,receipt:stepId===f.input.stepId?state.receipt:null,
   }))});
   expect(prepare.mock.calls.filter(([sql])=>sql.includes('FROM workbench_recovered_review_rework_approvals'))).toHaveLength(1);
  } finally {prepare.mockRestore();}
  expect(await f.call('getRecoveredReviewReworkStates',{...batchInput,handoffId:'unrelated-root'})).toEqual({states:stepIds.map(stepId=>({stepId,receipt:null}))});
  expect(f.store.db.prepare('SELECT total_changes() AS count').get().count).toBe(count);
  const revoked=await f.call('revokeRecoveredReviewRework',{receiptId:f.receipt.receiptId,reason:'UI test cancellation'});
  expect(revoked.revoked).toBe(true);
  expect((await f.call('getRecoveredReviewReworkState',f.input)).receipt).toMatchObject({status:'revoked',revocationReason:'UI test cancellation'});
 });

 it('rejects Guest, direct untrusted actions, extra fields and an unavailable runner',async()=>{
  const f=await productFixture();
  await expect(f.guest.invokeProductAction({method:'previewRecoveredReviewRework',args:[f.input]})).rejects.toThrow('owner-required');
  await expect(f.product.actions.previewRecoveredReviewRework(f.input)).rejects.toThrow('owner-required');
  await expect(f.call('previewRecoveredReviewRework',{...f.input,skipChecks:true})).rejects.toThrow('input-invalid');
  await reserve(f);await expect(f.start()).rejects.toThrow('runner-unavailable');
  expect(f.store.getNativeTextAuthorization(f.reservation.handoffId)).toBeNull();
  await f.product.closeRecoveredRework();
  await expect(f.call('previewRecoveredReviewRework',f.input)).rejects.toThrow('owner-required');
 });
 it('runs the exact Owner action chain, enforces both product role gates and budgets, then stops after review',async()=>{
  const f=await productFixture(),runs=[],failures=[];
  f.product.attachRecoveredReworkRunner({allowsGovernanceToolExecution:()=>false,resolveAgentContext:()=>null,abortReceipt:async()=>{},close:async()=>{},
   runClaimed:async({handoff,store:facade,activation})=>{try{
    const role=handoff.id===activation.binding.handoffId?'executor':'reviewer';runs.push(role);
    await expect(f.product.actions.previewRecoveredReviewRework(f.input)).rejects.toThrow('owner-required');
    const {sessionId,requestId}=handoff.execution,authorizationId=f.store.getNativeTextAuthorization(handoff.id).authorizationId;
    facade.setHandoffExecutionModelSelection(handoff.id,requestId,sessionId,route.modelSelection);
    facade.recordAgentSession({employeeId:handoff.agentId,taskId:handoff.id,handoffId:handoff.id,sessionId,scopeDigest:'a'.repeat(64),modelSelection:route.modelSelection});
    facade.markHandoffPromptIntent(handoff.id,requestId,sessionId,authorizationId);facade.markHandoffRunning(handoff.id);
    const input={handoffId:handoff.id,sessionId,requestId,authorizationId,employeeId:handoff.agentId};
    expect(await f.product.authorizeNativeModelRequest({...input,provider:route.provider,model:route.model})).toMatchObject({authorized:true});
    expect(await f.product.authorizeNativeModelRequest({...input,provider:route.provider,model:route.model})).toMatchObject({authorized:false});
    expect(await f.product.authorizeNativeFileTool({...input,toolName:'read'})).toBe(true);
    expect(await f.product.authorizeNativeFileTool({...input,toolName:'write'})).toBe(role==='executor');
    expect(await f.product.authorizeNativeToolOperation({...input,toolName:'workbench_request_session_switch',operation:'request'})).toBe(false);
    expect(await f.product.authorizeNativeToolOperation({...input,toolName:'workbench_manage_goal_workflow',operation:'read'})).toBe(true);
    expect(await f.product.authorizeNativeToolOperation({...input,toolName:'workbench_manage_goal_workflow',operation:'review'})).toBe(role==='reviewer');
    for(const operation of ['read-staffing-candidates','recheck-staffing-candidate','submit-staffing-proposal'])
     expect(await f.product.authorizeNativeToolOperation({...input,toolName:'workbench_manage_goal_workflow',operation})).toBe(false);
    expect(f.product.authorizeSubagentDelegation({context:{handoffId:handoff.id}})).toMatchObject({authorized:false});
    if(role==='reviewer'){
     const step=f.workflow.get(f.root.id).steps[0];
     f.workflow.updateAsAgent({handoffId:f.root.id,stepId:step.id,action:'review',decision:'accept',note:'synthetic accepted',attempt:step.attempt,resultDigest:step.attempts.at(-1).resultDigest,
      checks:step.acceptanceItems.map(item=>({itemId:item.id,status:'passed',evidence:'synthetic verified'}))},handoff.id);
    }
    facade.completeHandoffExecution(handoff.id,sessionId,{summary:'synthetic completed',metrics:[]},requestId);
   }catch(error){failures.push(error);throw error;}}});
  await reserve(f);const first=await f.start();await f.start();
  await waitFor(()=>failures.length||f.store.db.prepare('SELECT status FROM workbench_recovered_rework_activations WHERE activation_id=?').get(first.activationId)?.status==='finished');
  if(failures.length)throw failures[0];expect(runs).toEqual(['executor','reviewer']);
  expect(f.workflow.get(f.root.id).steps[0].status).toBe('accepted');
  const state=await f.call('getRecoveredReviewReworkState',f.input);
  expect(state.receipt).toMatchObject({status:'finished',executorUsed:1,reviewerUsed:1});
  expect(state.receipt.tasks).toHaveLength(2);
  expect(state.receipt.tasks.find(t=>t.role==='reviewer')).toMatchObject({decision:'accept',status:'completed'});
 });
 it('rejects a stale confirmation, current route drift and post-revocation cached file access',async()=>{
  const f=await productFixture();let current,release,aborted=false;const held=new Promise(r=>release=r);
  f.product.attachRecoveredReworkRunner({allowsGovernanceToolExecution:()=>false,resolveAgentContext:()=>null,close:async()=>{release();},
   abortReceipt:async receiptId=>{expect(receiptId).toBe(f.receipt.receiptId);expect(f.store.getNativeTextAuthorization(f.reservation.handoffId).revokedAt).toBeTruthy();aborted=true;release();},
   runClaimed:async({handoff,store:facade})=>{
    const {sessionId,requestId}=handoff.execution,authorizationId=f.store.getNativeTextAuthorization(handoff.id).authorizationId;
    facade.setHandoffExecutionModelSelection(handoff.id,requestId,sessionId,route.modelSelection);
    facade.recordAgentSession({employeeId:handoff.agentId,taskId:handoff.id,handoffId:handoff.id,sessionId,scopeDigest:'a'.repeat(64),modelSelection:route.modelSelection});
    facade.markHandoffPromptIntent(handoff.id,requestId,sessionId,authorizationId);facade.markHandoffRunning(handoff.id);
    current={handoffId:handoff.id,sessionId,requestId,authorizationId,employeeId:handoff.agentId};await held;
   }});
  await reserve(f);
  await expect(f.call('activateRecoveredReviewRework',{receiptId:f.receipt.receiptId,expectedActivationPreviewDigest:'0'.repeat(64),confirmed:true})).rejects.toThrow();
  expect(f.store.getNativeTextAuthorization(f.reservation.handoffId)).toBeNull();
  await f.start();await waitFor(()=>current);
  expect(f.product.isNativeFileToolSummaryCurrent({...current,toolName:'read'})).toBe(true);
  f.changeRoute();expect(await f.product.authorizeNativeFileTool({...current,toolName:'read'})).toBe(false);
  expect(await f.product.authorizeNativeModelRequest({...current,provider:route.provider,model:route.model})).toMatchObject({authorized:false});
  await f.call('revokeRecoveredReviewRework',{receiptId:f.receipt.receiptId,reason:'synthetic revoke'});
  expect((await f.call('getRecoveredReviewReworkState',f.input)).receipt.status).toBe('revoked');
  expect(aborted).toBe(true);expect(f.product.isNativeFileToolSummaryCurrent({...current,toolName:'read'})).toBe(false);
  expect(await f.product.authorizeNativeToolOperation({...current,toolName:'workbench_manage_goal_workflow',operation:'read'})).toBe(false);
  expect(f.store.db.prepare('SELECT count(*) n FROM workbench_recovered_rework_role_tasks').get().n).toBe(1);
 });

});
