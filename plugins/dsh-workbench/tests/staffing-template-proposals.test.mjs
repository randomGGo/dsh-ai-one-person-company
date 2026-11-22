import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowContinuation } from '../src/host/goal-workflow-continuation.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { ensureCompanyRoles } from '../src/host/preview-company-roles.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createAgentTemplateService } from '../src/host/agent-template-service.mjs';
import { createStaffingTemplateProposals } from '../src/host/staffing-template-proposals.mjs';
import { createGoalWorkflowTools } from '../src/host/goal-workflow-tools.mjs';
import { BUILTIN_AGENT_PRESETS } from '../src/shared/agent-preset-catalog.mjs';
const resources=[];
afterEach(()=>{for(const {store,dir} of resources.splice(0)){store.close();fs.rmSync(dir,{recursive:true,force:true});}});
async function fixture(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'staffing-templates-')),store=new WorkbenchStore(dir);resources.push({store,dir});
 ensureDefaultOrganization(store);createArchiveWorkspace({store,stateDir:dir,discoveryRoots:[]});const roles=ensureCompanyRoles(store);
 const card=store.saveCard({title:'合成人事需求',projectName:'项目甲',responsibleAgentId:roles.hr});
 const task=store.createHandoff({requestId:randomUUID(),goal:'请分析软件审核人员与模板缺口，并核对专用验收和水族职责',cardId:card.id,agentId:roles.hr});
 const provider='synthetic-provider',model='synthetic-model',modelSelection={source:'dsh-default',selection:null};
 const preview=store.previewNativeTextAuthorization({handoffId:task.id,provider,model});
 store.issueNativeTextAuthorization({handoffId:task.id,authorizationId:randomUUID(),provider,model,modelSelection,expiresAt:Date.now()+60000,maxModelRequests:2,
   expectedPreviewDigest:preview.previewDigest({allowArchiveExcerpts:false}),snapshotDigest:preview.snapshotDigest,instructionsDigest:preview.instructionsDigest,allowArchiveExcerpts:false});
 store.queueHandoffExecution(task.id);const requestId=randomUUID(),sessionId=randomUUID();store.claimNextQueuedExecution(requestId,sessionId);store.markHandoffRunning(task.id);
 store.recordAgentSession({employeeId:roles.hr,taskId:task.id,handoffId:task.id,sessionId,scopeDigest:'a'.repeat(64),modelSelection});
 const record={employeeId:roles.hr,handoffId:task.id,sessionId,requestId};
 const registry=createAgentTemplateService({db:store.db,isOwnerAction:()=>true,getSkills:()=>store.org.listSkills()});
 const preset={...BUILTIN_AGENT_PRESETS[0].preset,profile:{...BUILTIN_AGENT_PRESETS[0].preset.profile,name:'软件审核模板',description:'核对审核结果',deliverables:'专用验收清单',skills:['尚未安装技能']}};
 registry.registerAgentTemplate({templateId:'local:review',version:1,preset});
 const service=createStaffingTemplateProposals({store});return {store,service,registry,record,preset,task,card};
}
const keywords=['审核'];
function selected(proposal){const item=proposal.candidates.find(item=>item.templateId==='local:review');return {keywords,expectedProposalDigest:proposal.proposalDigest,templateId:item.templateId,version:item.version,digest:item.digest};}
describe('read-only task-bound HR staffing template advice',()=>{
 it('passes the existing Native grant gate only for the seeded live HR task, without exposing Owner APIs',async()=>{
  const f=await fixture();const product=await createDesktopProduct({store:f.store,stateDir:path.dirname(f.store.databasePath),
   resolveNativeTaskRequest:input=>input.handoffId===f.task.id&&input.sessionId===f.record.sessionId&&input.requestId===f.record.requestId,
   getModelCatalog:async()=>({default:{provider:'synthetic-provider',model:'synthetic-model'},groups:[{id:'synthetic-provider',name:'synthetic',models:[{id:'synthetic-model',name:'synthetic'}]}]})});
  try {
   const input={...f.record,toolName:'workbench_manage_goal_workflow',operation:'read-staffing-candidates'};
   const before=f.store.db.prepare('SELECT total_changes() AS n').get().n;
   expect(await product.authorizeNativeToolOperation(input)).toBe(true);
   expect(await product.authorizeNativeToolOperation({...input,operation:'recheck-staffing-candidate'})).toBe(true);
   expect(await product.authorizeNativeToolOperation({...input,employeeId:'spoofed-hr'})).toBe(false);
   expect(await product.authorizeNativeToolOperation({...input,requestId:'foreign'})).toBe(false);
   expect(()=>product.actions.listAgentTemplates({})).toThrow('owner-required');
   expect(product.actions.readStaffingCandidates).toBeUndefined();
   expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(before);
   f.store.revokeNativeTextAuthorization(f.task.id,f.store.getNativeTextAuthorization(f.task.id).authorizationId);
   expect(await product.authorizeNativeToolOperation(input)).toBe(false);
  } finally {await product.close();}
 });


 it('denies both staffing operations in a valid HR continuation executor scope',async()=>{
  const f=await fixture();const product=await createDesktopProduct({store:f.store,stateDir:path.dirname(f.store.databasePath),
   resolveNativeTaskRequest:()=>true,getModelCatalog:async()=>({default:{provider:'synthetic-provider',model:'synthetic-model'},groups:[{id:'synthetic-provider',name:'synthetic',models:[{id:'synthetic-model',name:'synthetic'}]}]})});
  try {
   const root=f.store.createHandoff({requestId:randomUUID(),goal:'审核需求',cardId:f.card.id,agentId:f.record.employeeId});
   const reviewer=await f.store.createAgent({name:'独立审核',projectName:'项目甲'});
   const workflow=createGoalWorkflowService(f.store);
   workflow.update({handoffId:root.id,action:'plan',steps:[{title:'审核需求',acceptance:'结果可核验'}]});
   const stepId=workflow.get(root.id).steps[0].id;
   const continuation=createGoalWorkflowContinuation({store:f.store,workflow,
    resolveRoute:async()=>({provider:'synthetic-provider',model:'synthetic-model',modelSelection:{source:'dsh-default',selection:null}}),
    issueNativeAuthorization:async({handoff,grant,participant,goalWorkflowStage})=>{
     const preview=f.store.previewNativeTextAuthorization({handoffId:handoff.id,provider:participant.provider,model:participant.model,goalWorkflowStage});
     return f.store.issueNativeTextAuthorization({handoffId:handoff.id,authorizationId:randomUUID(),provider:participant.provider,model:participant.model,
      modelSelection:preview.modelSelection,expectedPreviewDigest:preview.previewDigest({allowArchiveExcerpts:false}),expiresAt:grant.expiresAt,
      maxModelRequests:grant.maxModelRequests,allowArchiveExcerpts:false,snapshotDigest:preview.snapshotDigest,instructionsDigest:preview.instructionsDigest,goalWorkflowStage});
    },startHandoff:async(id)=>{
     const row=f.store.db.prepare('SELECT request_id FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id);
     f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='running',execution_session_id=?,execution_request_id=? WHERE id=?").run('continuation-session',row.request_id,id);
    }});
   const assigned={assigneeAgentIds:{[stepId]:root.agentId},reviewerAgentIds:{[stepId]:reviewer.id}};
   const preview=await continuation.preview(root.id,assigned);
   await continuation.issue({handoffId:root.id,...assigned,expectedPreviewDigest:preview.previewDigest,expiresAt:Date.now()+60000,maxModelRequests:4,maxDispatches:2});
   const id=workflow.get(root.id).steps[0].childHandoffId;
   const task=f.store.getHandoff(id),grant=f.store.getNativeTextAuthorization(id);
   const row=f.store.db.prepare('SELECT * FROM workbench_goal_workflow_continuation_tasks WHERE handoff_id=?').get(id);
   expect(f.store.isGoalWorkflowContinuationTaskValid(row,task,grant,{allowBudgetExhausted:true})).toBe(true);
   const input={handoffId:id,employeeId:task.agentId,sessionId:task.execution.sessionId,requestId:task.execution.requestId,toolName:'workbench_manage_goal_workflow'};
   expect(await product.authorizeNativeToolOperation({...input,operation:'read'})).toBe(true);
   for(const operation of ['read-staffing-candidates','recheck-staffing-candidate','submit-staffing-proposal']) expect(await product.authorizeNativeToolOperation({...input,operation})).toBe(false);
  } finally {await product.close();}
 });
 it('rejects both installed staffing tools without a Native grant despite the legacy general tool fallback',async()=>{
  const f=await fixture();const product=await createDesktopProduct({store:f.store,stateDir:path.dirname(f.store.databasePath)});
  const definitions=new Map(),agent={session:{id:f.record.sessionId},ctx:{tools:null}};
  agent.ctx.tools={modeFor:()=> 'native',get:(name,owner)=>owner===agent?definitions.get(name):undefined,register(definition){definitions.set(definition.name,definition);return()=>definitions.delete(definition.name);}};
  const tools=createGoalWorkflowTools({store:f.store,goalWorkflow:product.goalWorkflow,staffingTemplates:f.service,
   agentRegistry:{get:id=>id===f.record.sessionId?agent:null},defineTool:definition=>definition,authorizeToolOperation:input=>product.authorizeNativeToolOperation(input)});
  const dispose=tools.install(agent,f.task.id,f.record.requestId);
  try {
   const p=f.service.query(f.record,{keywords}),selection=selected(p);
   f.store.db.prepare('DELETE FROM workbench_native_text_authorizations WHERE handoff_id=?').run(f.task.id);
   expect(f.store.getNativeTextAuthorization(f.task.id)).toBeNull();
   const before=f.store.db.prepare('SELECT total_changes() AS n').get().n;
   const tool=definitions.get('workbench_manage_goal_workflow');
   for(const args of [{operation:'read-staffing-candidates',keywords},{operation:'submit-staffing-proposal',keywords,templateId:selection.templateId,templateVersion:selection.version,templateDigest:selection.digest,expectedProposalDigest:selection.expectedProposalDigest},{operation:'recheck-staffing-candidate',keywords,
    templateId:selection.templateId,templateVersion:selection.version,templateDigest:selection.digest,expectedProposalDigest:selection.expectedProposalDigest}]){
    expect(await product.authorizeNativeToolOperation({...f.record,toolName:tool.name,operation:args.operation})).toBe(true);
    await expect(tool.execute(args,{agent,name:tool.name})).rejects.toThrow('task-not-authorized');
   }
   expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(before);
  } finally {dispose();await product.close();}
 });

 it('prioritizes same-project personnel and returns real versioned templates and skill gaps without writes',async()=>{
  const f=await fixture();const reusable=await f.store.createAgent({name:'审核人员',projectName:'项目甲'});
  f.store.saveCard({title:'其他项目卡片',projectName:'项目乙'});
  await f.store.createAgent({name:'其他项目审核机密',projectName:'项目乙'});
  const before=f.store.db.prepare('SELECT total_changes() AS n').get().n;
  const p=f.service.query(f.record,{keywords});const checked=f.service.recheck(f.record,selected(p));
  expect(p.recommendation).toBe('reuse-existing-first');
  expect(p.existingPeople[0]).toMatchObject({agentId:reusable.id,status:'enabled',gaps:[]});
  expect(JSON.stringify(p)).not.toContain('其他项目审核机密');expect(JSON.stringify(p)).not.toContain('instructions');
  expect(checked.selected).toMatchObject({templateId:'local:review',version:1,unresolvedSkills:['尚未安装技能'],requiresOwnerDecision:true});
  expect(f.service.query(f.record,{keywords:['专用验收']}).candidates.map(item=>item.templateId)).toContain('local:review');
  expect(checked.binding).toMatchObject(f.record);expect(checked).toMatchObject({createsAgent:false,grantsPermissions:false,startsTask:false});
  expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(before);
 });
 it('rejects wrong actor/task/session/request and unseeded role-label impersonation',async()=>{
  const f=await fixture();const fake=await f.store.createAgent({name:'假人事',projectName:'项目甲'});
  for(const change of [{employeeId:fake.id},{handoffId:'foreign'},{sessionId:'foreign'},{requestId:'foreign'}])
    expect(()=>f.service.query({...f.record,...change},{keywords})).toThrow('task-not-authorized');
  f.store.db.prepare("UPDATE agents SET role_label='普通岗位' WHERE id=?").run(f.record.employeeId);
  expect(f.service.allows(f.record)).toBe(false);expect(()=>f.service.query(f.record,{keywords})).toThrow('task-not-authorized');
 });
 it('rejects expired grants and project drift; never restores disabled personnel',async()=>{
  const f=await fixture();const disabled=await f.store.createAgent({name:'审核停用人员',projectName:'项目甲'});
  f.store.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(disabled.id);
  const p=f.service.query(f.record,{keywords});expect(p.existingPeople[0]).toMatchObject({agentId:disabled.id,status:'disabled'});
  expect(p.recommendation).toBe('review-gaps-before-adding');
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+120000);
  try{expect(()=>f.service.query(f.record,{keywords})).toThrow('task-not-authorized');}finally{clock.mockRestore();}
  f.store.db.prepare('UPDATE workbench_cards SET project_name=? WHERE id=?').run('其他项目',f.card.id);
  expect(()=>f.service.query(f.record,{keywords})).toThrow('project-required');
 });
 it('rejects revocation and ambiguous session binding',async()=>{
  const f=await fixture();const old=f.store.listAgentSessionUsages.bind(f.store);f.store.listAgentSessionUsages=()=>[...old(),...old()];
  expect(()=>f.service.query(f.record,{keywords})).toThrow('task-ambiguous');f.store.listAgentSessionUsages=old;
  f.store.revokeNativeTextAuthorization(f.task.id,f.store.getNativeTextAuthorization(f.task.id).authorizationId);
  expect(()=>f.service.query(f.record,{keywords})).toThrow('task-not-authorized');
 });
 it('rejects new-template-version, roster and goal drift before rechecking a pinned candidate',async()=>{
  const f=await fixture();const p=f.service.query(f.record,{keywords});
  f.registry.registerAgentTemplate({templateId:'local:review',version:2,preset:f.preset});
  expect(()=>f.service.recheck(f.record,selected(p))).toThrow('stale');
  const current=f.service.query(f.record,{keywords});await f.store.createAgent({name:'新审核人员',projectName:'项目甲'});
  expect(()=>f.service.recheck(f.record,selected(current))).toThrow('stale');
  const final=f.service.query(f.record,{keywords});f.store.db.prepare('UPDATE workbench_handoffs SET goal=? WHERE id=?').run('审核目标已改变',f.task.id);
  expect(()=>f.service.recheck(f.record,selected(final))).toThrow('stale');
 });
 it('rejects tampered references, proposal digests and stored configuration',async()=>{
  const f=await fixture();const p=f.service.query(f.record,{keywords});
  for(const patch of [{digest:'0'.repeat(64)},{version:999},{templateId:'local:foreign'},{expectedProposalDigest:'0'.repeat(64)}])
    expect(()=>f.service.recheck(f.record,{...selected(p),...patch})).toThrow('stale');
  f.store.db.prepare("UPDATE workbench_agent_templates SET digest=? WHERE template_id='local:review'").run('0'.repeat(64));
  expect(()=>f.service.query(f.record,{keywords})).toThrow('integrity-mismatch');
 });
 it('requires literal current-goal phrases, rejects injection fields and clearly reports no match',async()=>{
  const f=await fixture();for(const input of [{keywords:['其他目标']},{keywords:[]},{keywords:['审']},{keywords,projectName:'项目乙'},{keywords,role:'owner'}])
    expect(()=>f.service.query(f.record,input)).toThrow();
  const evil={};Object.defineProperty(evil,'keywords',{enumerable:true,get(){throw Error('getter executed');}});
  expect(()=>f.service.query(f.record,evil)).toThrow('input-invalid');
  const empty=f.service.query(f.record,{keywords:['水族']});expect(empty.candidates).toEqual([]);expect(empty.gaps[0]).toContain('没有匹配模板');
 });
 it('connects the narrow tool using installed task identity and rejects Owner-field injection and stale goal',async()=>{
  const f=await fixture();const definitions=new Map();const agent={session:{id:f.record.sessionId},ctx:{tools:null}};
  agent.ctx.tools={modeFor:()=> 'native',get:(name,owner)=>owner===agent?definitions.get(name):undefined,register(definition){definitions.set(definition.name,definition);return()=>definitions.delete(definition.name);}};
  const tools=createGoalWorkflowTools({store:f.store,goalWorkflow:{get:()=>null,suggest:()=>null,updateAsAgent:()=>{throw Error('must not mutate');}},
    staffingTemplates:f.service,agentRegistry:{get:id=>id===f.record.sessionId?agent:null},defineTool:definition=>definition,authorizeToolOperation:async()=>true});
  const dispose=tools.install(agent,f.task.id,f.record.requestId);const tool=definitions.get('workbench_manage_goal_workflow'),exec={agent,name:tool.name};
  const result=JSON.parse((await tool.execute({operation:'read-staffing-candidates',keywords},exec)).result);
  expect(result.binding.handoffId).toBe(f.task.id);
  await expect(tool.execute({operation:'read-staffing-candidates',keywords,handoffId:'foreign'},exec)).rejects.toThrow('input-invalid');
  await expect(tool.execute({operation:'read-staffing-candidates',keywords},{...exec,agent:{}})).rejects.toThrow('not-authorized');
  f.store.db.prepare('UPDATE workbench_handoffs SET goal=? WHERE id=?').run('审核目标变更',f.task.id);
  await expect(tool.execute({operation:'read-staffing-candidates',keywords},exec)).rejects.toThrow('task-stale');dispose();
 });
});
