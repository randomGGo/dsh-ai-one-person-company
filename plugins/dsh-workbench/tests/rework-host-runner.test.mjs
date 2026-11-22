import { createRecoveredReworkExecutionRunner } from '../src/host/execution.mjs';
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

const directories = [], stores = [], schedulers = [], controllers=[];
afterEach(async () => {
  vi.restoreAllMocks();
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

// Test-side observation only. The runner is never handed runtime factories or global Store access.
function observeActivation(store,id) {
  const row=store.db.prepare('SELECT * FROM workbench_recovered_rework_activations WHERE activation_id=? OR receipt_id=?').get(id,id);
  if(!row)return null;
  return {activationId:row.activation_id,status:row.status,executorUsed:row.executor_used,reviewerUsed:row.reviewer_used,
    tasks:store.db.prepare('SELECT * FROM workbench_recovered_rework_role_tasks WHERE activation_id=? ORDER BY role').all(row.activation_id).map(task=>({...task,handoffId:task.handoff_id}))};
}

async function runnerFixture({hold=false,createHold=false,compaction=false}={}) {
  const f=await completedRework(),dependencies=()=>({store:f.store,workflow:f.workflow,...f.deps});
  const preview=await f.previewService.preview(f.input);
  const receipt=await createRecoveredReviewReworkApproval(dependencies()).approve({...f.input,requestId:randomUUID(),expectedPreviewDigest:preview.previewDigest,executorModelRequests:2,reviewerModelRequests:2,expiresAt:Date.now()+3600000});
  await createRecoveredReviewReworkReservation(dependencies()).reserveApprovedRework({receiptId:receipt.receiptId});
  const activationPreview=await createRecoveredReviewReworkActivationPreview(dependencies()).previewReservedReworkActivation({receiptId:receipt.receiptId});
  const agents=new Map(),titles=new Map(),presets=new Map(),requests=new Map(),runs=[];
  const ws={id:'synthetic-workspace',title:'Synthetic',path:f.workspace,sessionIds:[]};
  let release;const gate=new Promise(r=>release=r);
  const sessionController={
    create:async({sessionId})=>{if(createHold)await gate;const agent={id:sessionId,session:{id:sessionId,header:{cwd:f.workspace},requestHeader:()=>null},ctx:{on:()=>()=>{}},whenIdle:async()=>{}};
      const definitions=new Map();agent.ctx.tools={modeFor:()=> 'native',register:d=>{definitions.set(d.name,d);return()=>definitions.delete(d.name);},get:(name,scope)=>scope===agent?definitions.get(name):undefined};
      agents.set(sessionId,agent);ws.sessionIds.push(sessionId);return{sessionId};},
    prompt:async(input)=>{requests.set(input.sessionId,input);return{accepted:true};},
    async *follow({address},signal) {
      while(!requests.has(address.sessionId)&&!signal.aborted)await new Promise(r=>setImmediate(r));
      if(signal.aborted)return;
      const input=requests.get(address.sessionId),row=f.store.db.prepare('SELECT handoff_id,role FROM workbench_recovered_rework_role_tasks WHERE session_id=?').get(address.sessionId);
      runs.push(row.role);
      if(hold && row.role==='executor')await Promise.race([gate,new Promise(r=>signal.addEventListener('abort',r,{once:true}))]);
      if(signal.aborted)return;
      const request={sessionId:address.sessionId,requestId:input.requestId,provider:route.provider,model:route.model};
      expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(true);
      if(row.role==='reviewer') {const step=f.workflow.get(f.root.id).steps[0];f.workflow.updateAsAgent({handoffId:f.root.id,stepId:step.id,action:'review',decision:'accept',note:'synthetic',attempt:step.attempt,resultDigest:step.attempts.at(-1).resultDigest,checks:step.acceptanceItems.map(item=>({itemId:item.id,status:'passed',evidence:'synthetic'}))},row.handoff_id);}
      const events=[{type:'turn/start',seq:1,data:{turn:1}},{type:'user/message',seq:2,data:{source:{kind:'user',rpcId:input.requestId}}},{type:'assistant/message',seq:3,data:{turn:1,message:{content:[{type:'text',text:JSON.stringify({version:1,summary:'synthetic '+row.role,metrics:[]})}]}}},{type:'turn/end',seq:4,data:{turn:1,reason:{kind:'completed'}}}];
      if(compaction)events.splice(2,0,{type:'compaction/start',data:{turn:1}});
      events.forEach((event,index)=>event.seq=index+1);
      yield {type:'snapshot',cursor:events.length,hasMore:false,records:events.map(event=>({type:'event',event}))};
    },page:async()=>({records:[],hasMore:false})};
  const services={workspaceRegistry:{get:id=>id===ws.id?ws:null,list:()=>[ws]},permissionPresets:{catalog:()=>({options:['read-only','workspace-write'].map(value=>({value,name:value}))}),resolve:value=>({sandbox:value,approval:'ask'}),set:(session,value)=>presets.set(session.id,value),current:session=>presets.get(session.id)}};
  const nativeSessionSettings=createDshNativeSessionSettings({agentRegistry:agents,getService:name=>services[name],sessionController});
  f.setInspector(createWorkflowFileDeliveryInspector({store:f.store,nativeSessionSettings}));
  const runner=createRecoveredReworkExecutionRunner({sessionController,agentRegistry:agents,nativeSessionSettings,cwd:f.workspace,defineTool:d=>d,
    contextGovernance:{get:()=>null,saveCheckpointAsAgent(){},prepareRotationAsAgent(){},readResumePacket(){},recordRuntimeStatus(){}},
    sessionTitle:{get:async session=>titles.get(session.id),rename:async(session,title)=>titles.set(session.id,{title,source:{kind:'user'}})},
    getNativeExecutionReadiness:()=>({toolsReady:true,modelHookReady:true,nativeAuthorizationReady:true,requestIdentityReady:true}),
    authorizeNativeTaskRequest:()=>true,authorizeNativeModelRoute:input=>f.store.authorizeNativeModelRoute(input),loadTaskMemoryForPrompt:async()=>({status:'no-matching-documents'}),
    additionalAgentTools:[{nativeTextAccess:true,install:()=>()=>{},allows:()=>false}]});
  const runnerInputs=[];const controller=createRecoveredReviewReworkActivation({...dependencies(),runClaimed:input=>{runnerInputs.push(input);return runner.runClaimed(input);}});
  controllers.push({close:async()=>{const closing=controller.close();await runner.close();await closing;}});
  return Object.assign(f,{runner,controller,receipt,runs,release,requests,runnerInputs,activate:()=>controller.activate({receiptId:receipt.receiptId,expectedActivationPreviewDigest:activationPreview.activationPreviewDigest,confirmed:true})});
}
describe('real execution adapter with fixed recovered-rework facade',()=>{
  it('waits beyond prompt admission for watch terminal then runs independent review',async()=>{
    const f=await runnerFixture({hold:true});await f.activate();
    for(let i=0;i<100&&!f.runs.length;i++)await new Promise(r=>setImmediate(r));
    expect(f.runs).toEqual(['executor']);expect(f.requests.size).toBe(1);
    expect(observeActivation(f.store,f.receipt.receiptId).status).toBe('active');
    f.release();await f.controller.idle();
    expect(f.runs,JSON.stringify(f.store.db.prepare('SELECT id,execution_status,execution_error FROM workbench_handoffs').all())).toEqual(['executor','reviewer']);
    expect(observeActivation(f.store,f.receipt.receiptId)).toMatchObject({status:'finished',executorUsed:1,reviewerUsed:1});
  });
  it('revokes first, aborts only its watched receipt, and never starts reviewer',async()=>{
    const f=await runnerFixture({hold:true});await f.activate();for(let i=0;i<100&&!f.runs.length;i++)await new Promise(r=>setImmediate(r));
    await createRecoveredReviewReworkRevocation({store:f.store,workflow:f.workflow,...f.deps}).revoke({receiptId:f.receipt.receiptId,reason:'synthetic cancel'});
    await f.runner.abortReceipt(f.receipt.receiptId);await f.controller.idle();
    expect(f.runs).toEqual(['executor']);expect(observeActivation(f.store,f.receipt.receiptId).status).toBe('revoked');
  });
  it('rejects duplicate runner invocation without sending a second prompt or exposing runtime',async()=>{
    const f=await runnerFixture({hold:true});await f.activate();for(let i=0;i<100&&!f.runs.length;i++)await new Promise(r=>setImmediate(r));
    expect(f.runnerInputs).toHaveLength(1);const input=f.runnerInputs[0];
    expect(input.runtime).toBeUndefined();expect(input.store.db).toBeUndefined();expect(input.store.schedulerStore).toBeUndefined();
    await expect(f.runner.runClaimed(input)).rejects.toThrow('already-started');expect(f.requests.size).toBe(1);
    expect(()=>input.store.getNativeTextAuthorization(f.root.id)).toThrow('outside-activation');
    expect(()=>input.store.getNativeModelRequestBinding('other-session')).toThrow('outside-activation');
    expect(()=>input.store.getEnabledAgentProfile('other-agent')).toThrow('outside-activation');
    f.release();await f.controller.idle();
  });
  it('blocks after Owner revoke crosses asynchronous Session creation; sends no prompt',async()=>{
    const f=await runnerFixture({createHold:true});await f.activate();for(let i=0;i<50&&!f.runnerInputs.length;i++)await new Promise(r=>setImmediate(r));
    await createRecoveredReviewReworkRevocation({store:f.store,workflow:f.workflow,...f.deps}).revoke({receiptId:f.receipt.receiptId,reason:'during-create'});
    f.release();await f.runner.abortReceipt(f.receipt.receiptId);await f.controller.idle();
    expect(f.requests.size).toBe(0);expect(f.runs).toEqual([]);expect(observeActivation(f.store,f.receipt.receiptId).status).toBe('revoked');
  });

  it('blocks compaction rather than enabling generic session rotation or redispatch',async()=>{
    const f=await runnerFixture({compaction:true});await f.activate();await f.controller.idle();
    expect(f.runs).toEqual(['executor']);const task=observeActivation(f.store,f.receipt.receiptId).tasks[0];
    expect(f.store.getHandoff(task.handoffId).execution).toMatchObject({status:'interrupted',error:'rework-session-compaction-requires-owner'});
    expect(observeActivation(f.store,f.receipt.receiptId).status).toBe('blocked');
  });

});
