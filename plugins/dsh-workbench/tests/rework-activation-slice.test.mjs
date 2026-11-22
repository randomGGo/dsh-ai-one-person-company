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
import { HandoffExecutor } from '../src/host/execution.mjs';
import { createUpdateMaintenance } from '../src/host/update-maintenance.mjs';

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
  const acceptance = '核对合成交付及其证据。'.repeat(50).slice(0, 486) + '。';
  const planned = workflow.update({ handoffId: root.id, action: 'plan', acceptanceMode: 'itemized', steps: [{ title: '提交合成文件', acceptance, requiredFiles: ['result.mjs'] },...(twoSteps?[{title:'保持未派发',acceptance:'不得触发第二步'}]:[])] });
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
async function reservedFixture(options={}) {
  const f=await completedRework(options.twoSteps), dependencies=()=>({store:f.store,workflow:f.workflow,...f.deps});
  const preview=await f.previewService.preview(f.input);
  const receipt=await createRecoveredReviewReworkApproval(dependencies()).approve({...f.input,requestId:randomUUID(),expectedPreviewDigest:preview.previewDigest,
    executorModelRequests:options.executorMax??2,reviewerModelRequests:options.reviewerMax??2,expiresAt:Date.now()+3_600_000});
  const reservation=await createRecoveredReviewReworkReservation(dependencies()).reserveApprovedRework({receiptId:receipt.receiptId});
  const activationPreview=await createRecoveredReviewReworkActivationPreview(dependencies()).previewReservedReworkActivation({receiptId:receipt.receiptId});
  const runs=[], failures=[], registry=new Map(), presets=new Map();
  const syntheticWorkspace={id:'synthetic-workspace',title:'Synthetic',path:f.workspace,sessionIds:[]};
  const services={workspaceRegistry:{get:(id)=>id===syntheticWorkspace.id?syntheticWorkspace:null,list:()=>[syntheticWorkspace]},
    permissionPresets:{catalog:()=>({options:['read-only','workspace-write'].map(value=>({value,name:value}))}),
      resolve:(value)=>({sandbox:value,approval:'ask'}),set:(session,value)=>presets.set(session.id,value),current:(session)=>presets.get(session?.id)}};
  const sessionSettings=createDshNativeSessionSettings({agentRegistry:registry,getService:(name)=>services[name],sessionController:{create:async({sessionId})=>{
    syntheticWorkspace.sessionIds.push(sessionId);registry.set(sessionId,{id:sessionId,session:{id:sessionId,header:{cwd:f.workspace}}});return {sessionId};
  }}});
  f.setInspector(createWorkflowFileDeliveryInspector({store:f.store,nativeSessionSettings:sessionSettings}));
  const proof=(input)=>f.store.validateRecoveredReworkTask({...input,phase:'tool'});
  const fileAccess=createNativeDshFileToolAccess({store:f.store,agentRegistry:registry,nativeSessionSettings:sessionSettings,
    authorizeNativeTaskRequest:(input)=>{try{return !!proof(input);}catch{return false;}},
    isNativeFileToolSummaryCurrent:(input)=>{try{return proof(input)?.authorizationId===input.authorizationId;}catch{return false;}},
    authorizeNativeFileTool:async(input)=>{try{return proof(input)?.authorizationId===input.authorizationId;}catch{return false;}},
    getWorkingDirectory:()=>({ensure:async()=>f.workspace,get:()=>f.workspace})});
  const runClaimed=async (runnerInput)=>{
    const {handoff,store:facade,activation}=runnerInput;
    expect(Object.keys(runnerInput).sort()).toEqual(['activation','handoff','store']);
    expect(runnerInput.runtime).toBeUndefined();
    expect(facade.schedulerStore).toBeUndefined();expect(facade.createRecoveredReworkRuntime).toBeUndefined();
    const task=activation.tasks.find((item)=>item.handoffId===handoff.id);runs.push(task.role);
    f.facade=facade;f.lastHandoff=handoff;f.runnerInput=runnerInput;
    try {
      const {sessionId,requestId}=handoff.execution;
      const native=f.store.getNativeTextAuthorization(handoff.id);
      const settings=f.store.getManagedSessionExecutionChoice(handoff.id).nativeSessionSettings;
      await sessionSettings.create({selection:settings,sessionId});
      facade.setHandoffExecutionModelSelection(handoff.id,requestId,sessionId,route.modelSelection);
      facade.recordAgentSession({employeeId:handoff.agentId,taskId:handoff.id,handoffId:handoff.id,sessionId,
        scopeDigest:createHash('sha256').update(`${handoff.id}:${requestId}`).digest('hex'),modelSelection:route.modelSelection});
      facade.markHandoffPromptIntent(handoff.id,requestId,sessionId,native.authorizationId);
      facade.markHandoffRunning(handoff.id);
      const request={sessionId,requestId,provider:route.provider,model:route.model};
      expect(f.store.authorizeNativeModelRoute(request).authorized).toBe(true);
      expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(true);
      const fileExec={agent:registry.get(sessionId),name:task.role==='executor'?'write':'read',arguments:{file_path:'result.mjs'},turn:1};
      expect(await fileAccess.preExecute(fileExec)).toBeNull();expect(fileAccess.allows(fileExec)).toBe(true);
      if(task.role==='reviewer') {
        expect((await fileAccess.preExecute({...fileExec,name:'write'}))?.kind).toBe('deny');
        expect((await fileAccess.preExecute({...fileExec,name:'edit'}))?.kind).toBe('deny');
      }
      expect((await fileAccess.preExecute({...fileExec,arguments:{file_path:'../outside.mjs'}}))?.kind).toBe('deny');
      if(options.onRun) await options.onRun({f,task,facade,handoff,request,activation,fileAccess,fileExec});
      if(options.hold) return;
      if(task.role==='executor') fs.writeFileSync(path.join(f.workspace,'result.mjs'),'export const answer = 43;');
      else {
        const step=f.workflow.get(f.root.id).steps[0],decision=options.decision??'accept';
        f.workflow.updateAsAgent({handoffId:f.root.id,stepId:step.id,action:'review',decision,note:'合成独立审核',attempt:step.attempt,
          resultDigest:step.attempts.at(-1).resultDigest,checks:step.acceptanceItems.map((item)=>({itemId:item.id,status:decision==='accept'?'passed':decision,evidence:'合成证据'}))},handoff.id);
      }
      facade.completeHandoffExecution(handoff.id,sessionId,{summary:`synthetic ${task.role}`,metrics:[]},requestId);
    } catch(error) {failures.push(error);throw error;}
  };
  const controller=createRecoveredReviewReworkActivation({...dependencies(),runClaimed,updateMaintenance:options.updateMaintenance,
    resolveRoute:async(id)=>options.resolveRoute?options.resolveRoute(f,id):f.deps.resolveRoute(id)});controllers.push(controller);
  Object.assign(f,{receipt,reservation,activationPreview,controller,runs,failures,dependencies});
  f.activate=()=>controller.activate({receiptId:receipt.receiptId,expectedActivationPreviewDigest:activationPreview.activationPreviewDigest,confirmed:true});
  return f;
}

describe('isolated activated rework vertical slice',()=>{
  it('executes a fresh executor and independent reviewer once through real Scheduler, Native gates and workflow',async()=>{
    const f=await reservedFixture();const old=f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations ORDER BY rowid').all();
    const started=await f.activate();await f.controller.idle();
    if(f.failures.length) throw f.failures[0];
    expect(f.runs).toEqual(['executor','reviewer']);
    const final=observeActivation(f.store,started.activationId);
    expect(final.status).toBe('finished');expect(final.executorUsed).toBe(1);expect(final.reviewerUsed).toBe(1);
    const step = f.workflow.get(f.root.id).steps[0];
    expect(step.status).toBe('accepted');
    expect(f.store.getHandoff(step.reviewAssignment.handoffId).snapshot.goal.endsWith(step.acceptance)).toBe(true);
    expect(f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuations ORDER BY rowid').all()).toEqual(old);
    for(const task of final.tasks) {
      expect(f.store.getNativeTextAuthorization(task.handoffId).revokedAt).toBeTruthy();
      expect(()=>f.store.queueHandoffExecution(task.handoffId)).toThrow('reservation-not-executable');
    }
    await f.activate();await f.controller.idle();expect(f.runs).toEqual(['executor','reviewer']);
  });
  it.each(['rework','pending_verification','check_failed'])('closes one independent %s review without dispatching another attempt',async(decision)=>{
    const f=await reservedFixture({decision});await f.activate();await f.controller.idle();if(f.failures.length)throw f.failures[0];
    expect(f.runs).toEqual(['executor','reviewer']);const step=f.workflow.get(f.root.id).steps[0];
    expect(step.review.decision).toBe(decision);expect(step.attempt).toBe(2);expect(observeActivation(f.store,f.receipt.receiptId).status).toBe('finished');
  });
  it('charges each role independently and rejects one beyond its own newly approved cap',async()=>{
    const f=await reservedFixture({executorMax:2,reviewerMax:3,onRun:({f,task,request})=>{
      const max=task.role==='executor'?2:3;
      for(let n=1;n<max;n++)expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(true);
      expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(false);
    }});await f.activate();await f.controller.idle();if(f.failures.length)throw f.failures[0];
    expect(observeActivation(f.store,f.receipt.receiptId)).toMatchObject({executorUsed:2,reviewerUsed:3,status:'finished'});
  });
  it('coalesces concurrent identical Owner activation without another task, Native leaf, or launch',async()=>{
    const f=await reservedFixture();const out=await Promise.all([f.activate(),f.activate(),f.activate()]);
    await f.controller.idle();if(f.failures.length)throw f.failures[0];
    expect(new Set(out.map((a)=>a.activationId)).size).toBe(1);expect(f.runs).toEqual(['executor','reviewer']);
  });
  it('requires explicit Owner confirmation and unchanged activation digest',async()=>{
    const f=await reservedFixture();
    await expect(f.controller.activate({receiptId:f.receipt.receiptId,expectedActivationPreviewDigest:f.activationPreview.activationPreviewDigest})).rejects.toThrow();
    await expect(f.controller.activate({receiptId:f.receipt.receiptId,expectedActivationPreviewDigest:'a'.repeat(64),confirmed:true})).rejects.toThrow();
    f.deps.isOwnerAction=()=>false;
    const c=createRecoveredReviewReworkActivation({...f.dependencies(),runClaimed:()=>{throw new Error('must-not-run');}});controllers.push(c);
    await expect(c.activate({receiptId:f.receipt.receiptId,expectedActivationPreviewDigest:f.activationPreview.activationPreviewDigest,confirmed:true})).rejects.toThrow();
    expect(f.runs).toEqual([]);
  });
  it.each(['file','context','source','expiry','revoke'])('rejects %s drift before activation with no new Native grant',async(change)=>{
    const f=await reservedFixture();const before=f.store.db.prepare('SELECT count(*) n FROM workbench_native_text_authorizations').get().n;
    if(change==='file')fs.writeFileSync(path.join(f.workspace,'result.mjs'),'drift');
    if(change==='context')await f.store.updateAgent({id:f.reviewer.id,instructions:'drift'});
    if(change==='source')f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='failed' WHERE id=?").run(f.childId);
    if(change==='expiry')vi.spyOn(Date,'now').mockReturnValue(f.receipt.expiresAt+1);
    if(change==='revoke')await createRecoveredReviewReworkRevocation(f.dependencies()).revoke({receiptId:f.receipt.receiptId});
    await expect(f.activate()).rejects.toThrow();expect(f.runs).toEqual([]);
    expect(f.store.db.prepare('SELECT count(*) n FROM workbench_native_text_authorizations').get().n).toBe(before);
  });

  it('holds delayed rework during update maintenance and wakes the approved queue once after release',async()=>{
    const updateMaintenance=createUpdateMaintenance();
    const f=await reservedFixture({updateMaintenance});
    const blocker=f.store.createHandoff({requestId:randomUUID(),goal:'synthetic occupied slot',cardId:f.root.cardId,agentId:f.root.agentId});
    f.store.db.prepare("INSERT INTO workbench_execution_queue(handoff_id,state,requested_at) VALUES (?,'claimed',?)").run(blocker.id,new Date().toISOString());
    f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id='occupied-session',execution_request_id='occupied-request' WHERE id=?").run(blocker.id);
    const a=await f.activate();expect(f.runs).toEqual([]);expect(f.store.getHandoff(f.reservation.handoffId).execution.status).toBe('queued');
    await f.activate();expect(f.runs).toEqual([]);
    const ownerExecutor=new HandoffExecutor({store:f.store,maintenance:updateMaintenance,sessionController:{},cwd:f.workspace});
    try {
      const operationId=randomUUID();
      updateMaintenance.begin(operationId);
      f.store.failHandoffExecution(blocker.id,'synthetic slot released');
      await new Promise(resolve=>setImmediate(resolve));
      await f.controller.idle();
      expect(f.runs).toEqual([]);
      expect(f.store.getHandoff(f.reservation.handoffId).execution.status).toBe('queued');
      updateMaintenance.end(operationId);
      await ownerExecutor.resumeAfterUpdateMaintenance();
      await new Promise(resolve=>setImmediate(resolve));
      await f.controller.idle();
      if(f.failures.length)throw f.failures[0];
      expect(f.runs).toEqual(['executor','reviewer']);
      expect(observeActivation(f.store,a.activationId).status).toBe('finished');
    } finally {
      await ownerExecutor.dispose();
    }
  });
  it('reports recovered rework activity between task completion and reviewer queue creation', async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let executorCompleted = false;
    const f = await reservedFixture({
      onRun: ({ task }) => { if (task.role === 'executor') executorCompleted = true; },
      resolveRoute: async () => {
        if (executorCompleted) { entered.resolve(); await release.promise; }
        return route;
      },
    });
    try {
      await f.activate();
      await entered.promise;
      expect(f.store.hasQueuedHandoffs()).toBe(false);
      expect(f.store.getExecutionSettings().activeCount).toBe(0);
      expect(f.controller.pendingOperations?.()).toBeGreaterThan(0);
    } finally {
      release.resolve();
      await f.controller.idle();
    }
    expect(f.controller.pendingOperations()).toBe(0);
  });
  it('revocation during an executor await immediately blocks model and tool gates and never starts review',async()=>{
    let entered,release;const ready=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
    const f=await reservedFixture({hold:true,onRun:async({f,request,handoff,fileAccess,fileExec})=>{
      entered();await gate;
      expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(false);
      expect(fileAccess.allows(fileExec)).toBe(false);expect((await fileAccess.preExecute(fileExec))?.kind).toBe('deny');
      expect(()=>f.store.validateRecoveredReworkTask({handoffId:handoff.id,phase:'tool',sessionId:request.sessionId,requestId:request.requestId})).toThrow();
    }});await f.activate();await ready;
    await createRecoveredReviewReworkRevocation(f.dependencies()).revoke({receiptId:f.receipt.receiptId,reason:'stop while awaiting'});
    release();await f.controller.idle();if(f.failures.length)throw f.failures[0];
    expect(f.runs).toEqual(['executor']);expect(observeActivation(f.store,f.receipt.receiptId).status).toBe('revoked');
    expect(f.store.getNativeTextAuthorization(f.reservation.handoffId).revokedAt).toBeTruthy();
  });
  it('revocation across async route validation prevents any activation or dispatch',async()=>{
    const f=await reservedFixture();let calls=0;
    const c=createRecoveredReviewReworkActivation({...f.dependencies(),resolveRoute:async()=>{
      if(++calls===1)await createRecoveredReviewReworkRevocation(f.dependencies()).revoke({receiptId:f.receipt.receiptId});return route;
    },runClaimed:()=>{throw new Error('must-not-run');}});controllers.push(c);
    await expect(c.activate({receiptId:f.receipt.receiptId,expectedActivationPreviewDigest:f.activationPreview.activationPreviewDigest,confirmed:true})).rejects.toThrow();
    expect(f.runs).toEqual([]);
  });
  it('cold Store reopen blocks a queued activation and revokes its leaf without replay',async()=>{
    const f=await reservedFixture();const blocker=f.store.createHandoff({requestId:randomUUID(),goal:'synthetic full slot',cardId:f.root.cardId,agentId:f.root.agentId});
    f.store.db.prepare("INSERT INTO workbench_execution_queue(handoff_id,state,requested_at) VALUES (?,'claimed',?)").run(blocker.id,new Date().toISOString());
    f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='running' WHERE id=?").run(blocker.id);
    const a=await f.activate();expect(f.runs).toEqual([]);
    // No live launch promise exists: abandon the queued scheduler to simulate process loss, then actually reopen SQLite.
    controllers.splice(controllers.indexOf(f.controller),1);await f.reopen();
    const c=createRecoveredReviewReworkActivation({...f.dependencies(),runClaimed:()=>{throw new Error('must-not-run');}});controllers.push(c);
    const after=await c.activate({receiptId:f.receipt.receiptId,expectedActivationPreviewDigest:f.activationPreview.activationPreviewDigest,confirmed:true});
    expect(after.activationId).toBe(a.activationId);expect(after.status).toBe('blocked');
    expect(f.store.getNativeTextAuthorization(f.reservation.handoffId).revokedAt).toBeTruthy();
    await c.pump();await c.idle();expect(f.runs).toEqual([]);
  });

  it('rejects forged session, request, tool role and foreign handoff use of the dedicated facade',async()=>{
    const f=await reservedFixture({onRun:({f,facade,handoff,request})=>{
      expect(f.store.authorizeNativeModelRequest({...request,requestId:'forged'}).authorized).toBe(false);
      expect(()=>f.store.validateRecoveredReworkTask({handoffId:handoff.id,phase:'tool',...request,sessionId:'forged'})).toThrow();
      expect(()=>facade.markHandoffRunning(f.childId)).toThrow();
      expect(()=>facade.getHandoff(f.childId)).toThrow();
      expect(facade.db).toBeUndefined();expect(facade.issueNativeTextAuthorization).toBeUndefined();
    }});await f.activate();await f.controller.idle();if(f.failures.length)throw f.failures[0];
  });
  it('cold reopen interrupts running execution, retains identifiers and never creates reviewer',async()=>{
    const f=await reservedFixture({hold:true});const a=await f.activate();await f.controller.idle();if(f.failures.length)throw f.failures[0];
    const before=f.store.getHandoff(f.reservation.handoffId).execution;
    controllers.splice(controllers.indexOf(f.controller),1);await f.reopen();
    const c=createRecoveredReviewReworkActivation({...f.dependencies(),runClaimed:()=>{throw new Error('must-not-run');}});controllers.push(c);
    const result=await c.activate({receiptId:f.receipt.receiptId,expectedActivationPreviewDigest:f.activationPreview.activationPreviewDigest,confirmed:true});
    expect(result.activationId).toBe(a.activationId);expect(result.status).toBe('blocked');
    expect(f.store.getHandoff(f.reservation.handoffId).execution).toMatchObject({status:'interrupted',sessionId:before.sessionId,requestId:before.requestId});
    expect(result.tasks).toHaveLength(1);expect(result.executorUsed).toBe(1);expect(f.runs).toEqual(['executor']);
  });
  it('reviewer evidence drift denies model and previously prepared file access without another dispatch',async()=>{
    // A normal runner reaches reviewer; change evidence only after its real first request.
    const g=await reservedFixture({onRun:({f,task,request,fileAccess,fileExec})=>{
      if(task.role!=='reviewer')return;
      fs.writeFileSync(path.join(f.workspace,'result.mjs'),'tampered reviewer evidence');
      expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(false);expect(fileAccess.allows(fileExec)).toBe(false);
    }});
    await g.activate();await g.controller.idle();expect(g.failures).toHaveLength(1);
    expect(g.runs).toEqual(['executor','reviewer']);expect(observeActivation(g.store,g.receipt.receiptId).status).toBe('blocked');
  });

  it('accepting the selected step never dispatches or changes the next planned step',async()=>{
    const f=await reservedFixture({twoSteps:true}),before=f.workflow.get(f.root.id).steps[1];
    await f.activate();await f.controller.idle();if(f.failures.length)throw f.failures[0];
    expect(f.workflow.get(f.root.id).steps[1]).toEqual(before);expect(f.runs).toEqual(['executor','reviewer']);
  });

  it('revoking across executor-to-reviewer route await cannot publish a reviewer child or fresh leaf',async()=>{
    let revoked=false;
    const f=await reservedFixture({resolveRoute:async(f)=>{
      if(!revoked && f.reservation && f.store.getHandoff(f.reservation.handoffId).execution.status==='completed') {
        revoked=true;await createRecoveredReviewReworkRevocation(f.dependencies()).revoke({receiptId:f.receipt.receiptId});
      }
      return route;
    }});
    await f.activate();await f.controller.idle();if(f.failures.length)throw f.failures[0];
    expect(revoked).toBe(true);expect(f.runs).toEqual(['executor']);expect(observeActivation(f.store,f.receipt.receiptId).tasks).toHaveLength(1);
    expect(f.workflow.get(f.root.id).steps[0].attempt).toBe(2);
  });
  it('expiry during the running executor blocks both request spending and cached file access',async()=>{
    const f=await reservedFixture({hold:true,onRun:({f,request,fileAccess,fileExec})=>{
      vi.spyOn(Date,'now').mockReturnValue(f.receipt.expiresAt+1);
      expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(false);expect(fileAccess.allows(fileExec)).toBe(false);
    }});await f.activate();await f.controller.idle();if(f.failures.length)throw f.failures[0];expect(f.runs).toEqual(['executor']);
  });

  it('queued file drift blocks and revokes the scope permanently before any launch',async()=>{
    const f=await reservedFixture();const blocker=f.store.createHandoff({requestId:randomUUID(),goal:'synthetic occupied',cardId:f.root.cardId,agentId:f.root.agentId});
    f.store.db.prepare("INSERT INTO workbench_execution_queue(handoff_id,state,requested_at) VALUES (?,'claimed',?)").run(blocker.id,new Date().toISOString());
    f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='running' WHERE id=?").run(blocker.id);
    await f.activate();const original=fs.readFileSync(path.join(f.workspace,'result.mjs'));
    fs.writeFileSync(path.join(f.workspace,'result.mjs'),'changed while queued');f.store.failHandoffExecution(blocker.id,'released');
    await f.controller.pump();await f.controller.idle();expect(f.runs).toEqual([]);
    expect(f.store.getNativeTextAuthorization(f.reservation.handoffId).revokedAt).toBeTruthy();
    fs.writeFileSync(path.join(f.workspace,'result.mjs'),original);await f.controller.pump();expect(f.runs).toEqual([]);
    const result=await f.activate();expect(result.status).toBe('blocked');
  });

  it('changed reviewer route after executor completion blocks handoff of the fresh result',async()=>{
    const f=await reservedFixture({resolveRoute:async(f)=>f.reservation&&f.store.getHandoff(f.reservation.handoffId).execution.status==='completed'
      ? {...route,model:'changed-after-executor'}:route});
    await f.activate();await expect(f.controller.idle()).rejects.toThrow('evidence-invalid');
    expect(f.runs).toEqual(['executor']);expect(observeActivation(f.store,f.receipt.receiptId).status).toBe('blocked');
    expect(observeActivation(f.store,f.receipt.receiptId).tasks).toHaveLength(1);
  });

  it('rolls back result capture, reviewer handoff and role grant together when the role insert fails',async()=>{
    const f=await reservedFixture({onRun:({f,task})=>{
      if(task.role==='executor')f.store.db.exec("CREATE TRIGGER synthetic_review_failure BEFORE INSERT ON workbench_recovered_rework_role_tasks WHEN NEW.role='reviewer' BEGIN SELECT RAISE(ABORT,'synthetic-review-rollback'); END;");
    }}), before=f.store.db.prepare('SELECT count(*) n FROM workbench_handoffs').get().n;
    await f.activate();await expect(f.controller.idle()).rejects.toThrow('synthetic-review-rollback');
    expect(f.store.db.prepare('SELECT count(*) n FROM workbench_handoffs').get().n).toBe(before);
    const step=f.workflow.get(f.root.id).steps[0];expect(step.status).toBe('dispatched');expect(step.result).toBeUndefined();
    expect(observeActivation(f.store,f.receipt.receiptId)).toMatchObject({status:'blocked'});
    expect(observeActivation(f.store,f.receipt.receiptId).tasks).toHaveLength(1);expect(f.runs).toEqual(['executor']);
  });

  it('gives the runner only its frozen evidence and scoped facade, never a factory for another activation',async()=>{
    const f=await reservedFixture({onRun:({f,facade,activation})=>{
      expect(Object.isFrozen(f.runnerInput)).toBe(true);expect(Object.isFrozen(activation)).toBe(true);
      expect(Object.isFrozen(activation.binding)).toBe(true);expect(Object.isFrozen(activation.tasks)).toBe(true);
      expect(()=>{activation.binding.target.rootHandoffId='another-root';}).toThrow();
      expect(f.runnerInput.runtime?.schedulerStore?.('activation-B')).toBeUndefined();
      for(const name of ['schedulerStore','createRecoveredReworkRuntime','activate','attachReviewer','finishRole','stopActivation','getActivation','findTask','db','transaction']) {
        expect(facade[name],name).toBeUndefined();expect(activation[name],name).toBeUndefined();
      }
      // The remaining execution capability cannot act even on another real task in this same Store.
      expect(()=>facade.markHandoffRunning(f.childId)).toThrow();expect(()=>facade.getHandoff(f.childId)).toThrow();
    }});await f.activate();await f.controller.idle();if(f.failures.length)throw f.failures[0];expect(f.runs).toEqual(['executor','reviewer']);
  });

});
