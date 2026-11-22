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
const resources=[],secondaryStores=[];
afterEach(()=>{for(const store of secondaryStores.splice(0))store.close();for(const {store,dir} of resources.splice(0)){store.close();fs.rmSync(dir,{recursive:true,force:true});}});
async function fixture(twoStores=false){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'staffing-templates-')),store=new WorkbenchStore(dir);resources.push({store,dir});
 const second=twoStores?new WorkbenchStore(dir):null;if(second)secondaryStores.push(second);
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
 const service=createStaffingTemplateProposals({store});return {store,service,registry,record,preset,task,card,second};
}
const keywords=['审核'];
function selected(proposal){const item=proposal.candidates.find(item=>item.templateId==='local:review');return {keywords,expectedProposalDigest:proposal.proposalDigest,templateId:item.templateId,version:item.version,digest:item.digest};}

function ownerService(f){return createStaffingTemplateProposals({store:f.store,isOwnerAction:()=>true,previewTemplate:input=>f.registry.previewAgentTemplate(input)});}
function submit(f){const p=f.service.query(f.record,{keywords});return f.service.submit(f.record,selected(p));}
describe('persistent HR advice to Owner editable draft',()=>{
 it('persists an idempotent bound recommendation and confirms only a rechecked draft, not an Agent',async()=>{
  const f=await fixture();await f.store.createAgent({name:'审核现有成员',projectName:'项目甲'});
  const people=f.store.db.prepare('SELECT count(*) AS n FROM agents').get().n;
  const saved=submit(f);expect(submit(f).proposalId).toBe(saved.proposalId);
  const service=ownerService(f),list=service.ownerActions.listStaffingProposals({});expect(list).toHaveLength(1);
  // Reconstructing the service reads persisted evidence, not a process-local cache.
  const fresh=ownerService(f),preview=fresh.ownerActions.previewStaffingProposal({proposalId:saved.proposalId});
  expect(preview.recommendation).toBe('reuse-existing-first');expect(preview.selected.unresolvedSkills).toEqual(['尚未安装技能']);
  const before=f.store.db.prepare('SELECT total_changes() AS n').get().n;
  const result=fresh.ownerActions.confirmStaffingProposalDraft({proposalId:saved.proposalId,expectedPreviewDigest:preview.previewDigest,confirmed:true});
  expect(result.profile.name).toBe('软件审核模板');expect(result).toMatchObject({createsAgent:false,grantsPermissions:false,startsTask:false});
  expect(f.store.db.prepare('SELECT count(*) AS n FROM agents').get().n).toBe(people);
  expect(f.store.db.prepare('SELECT total_changes() AS n').get().n).toBe(before);
 });

 it('survives a real database close/reopen and permits completed bound advice but rejects failed tasks',async()=>{
  const f=await fixture(),saved=submit(f),dir=resources.find(item=>item.store===f.store).dir;
  f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='completed' WHERE id=?").run(f.task.id);
  f.store.close();const reopened=new WorkbenchStore(dir);resources.find(item=>item.store===f.store).store=reopened;f.store=reopened;
  f.registry=createAgentTemplateService({db:reopened.db,isOwnerAction:()=>true,getSkills:()=>reopened.org.listSkills()});
  const owner=ownerService(f).ownerActions;expect(owner.previewStaffingProposal({proposalId:saved.proposalId}).selected.templateId).toBe('local:review');
  reopened.db.prepare("UPDATE workbench_handoffs SET execution_status='failed' WHERE id=?").run(f.task.id);
  expect(()=>owner.previewStaffingProposal({proposalId:saved.proposalId})).toThrow('task-not-authorized');
 });
 it('requires Owner identity, explicit confirmation and exact fields',async()=>{
  const f=await fixture(),saved=submit(f),owner=ownerService(f).ownerActions;
  expect(()=>f.service.ownerActions.listStaffingProposals({})).toThrow('owner-required');
  expect(()=>f.service.ownerActions.previewStaffingProposal({proposalId:saved.proposalId})).toThrow('owner-required');
  const preview=owner.previewStaffingProposal({proposalId:saved.proposalId});
  for(const patch of [{confirmed:false},{expectedPreviewDigest:'0'.repeat(64)},{role:'owner'}])
   expect(()=>owner.confirmStaffingProposalDraft({proposalId:saved.proposalId,expectedPreviewDigest:preview.previewDigest,confirmed:true,...patch})).toThrow();
 });
 it.each(['template','person','task','revoke','payload'])('rejects %s drift between preview and confirmation',async(kind)=>{
  const f=await fixture(),saved=submit(f),owner=ownerService(f).ownerActions;
  const preview=owner.previewStaffingProposal({proposalId:saved.proposalId});
  if(kind==='template') f.registry.registerAgentTemplate({templateId:'local:review',version:2,preset:f.preset});
  if(kind==='person') await f.store.createAgent({name:'审核新成员',projectName:'项目甲'});
  if(kind==='task') f.store.db.prepare('UPDATE workbench_handoffs SET goal=? WHERE id=?').run('审核目标变化',f.task.id);
  if(kind==='revoke') f.store.revokeNativeTextAuthorization(f.task.id,f.store.getNativeTextAuthorization(f.task.id).authorizationId);
  if(kind==='payload') f.store.db.prepare('UPDATE workbench_staffing_proposals SET payload_json=? WHERE id=?').run('{}',saved.proposalId);
  expect(()=>owner.confirmStaffingProposalDraft({proposalId:saved.proposalId,expectedPreviewDigest:preview.previewDigest,confirmed:true})).toThrow();
 });
 it('rejects forged submit identity and stale references without creating an inbox',async()=>{
  const f=await fixture(),p=f.service.query(f.record,{keywords});
  expect(()=>f.service.submit({...f.record,sessionId:'foreign'},selected(p))).toThrow('task-not-authorized');
  expect(()=>f.service.submit(f.record,{...selected(p),digest:'0'.repeat(64)})).toThrow('template-stale');
  expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='workbench_staffing_proposals'").get()).toBeUndefined();
 });

 it('submits through the installed tool with actual Native gate and rejects injected Owner fields',async()=>{
  const f=await fixture(),definitions=new Map(),agent={session:{id:f.record.sessionId},ctx:{tools:null}};
  agent.ctx.tools={modeFor:()=> 'native',get:(name,owner)=>owner===agent?definitions.get(name):undefined,register(definition){definitions.set(definition.name,definition);return()=>definitions.delete(definition.name);}};
  const product=await createDesktopProduct({store:f.store,stateDir:path.dirname(f.store.databasePath),resolveNativeTaskRequest:()=>true,
   getModelCatalog:async()=>({default:{provider:'synthetic-provider',model:'synthetic-model'},groups:[{id:'synthetic-provider',name:'synthetic',models:[{id:'synthetic-model',name:'synthetic'}]}]})});
  const tools=createGoalWorkflowTools({store:f.store,goalWorkflow:product.goalWorkflow,staffingTemplates:f.service,
   agentRegistry:{get:id=>id===f.record.sessionId?agent:null},defineTool:definition=>definition,authorizeToolOperation:input=>product.authorizeNativeToolOperation(input)});
  const dispose=tools.install(agent,f.task.id,f.record.requestId);
  try{
   const selection=selected(f.service.query(f.record,{keywords})),tool=definitions.get('workbench_manage_goal_workflow');
   const args={operation:'submit-staffing-proposal',keywords,templateId:selection.templateId,templateVersion:selection.version,templateDigest:selection.digest,expectedProposalDigest:selection.expectedProposalDigest};
   await expect(tool.execute({...args,role:'owner'},{agent,name:tool.name})).rejects.toThrow('input-invalid');
   const result=JSON.parse((await tool.execute(args,{agent,name:tool.name})).result);expect(result.submitted).toBe(true);
   expect(ownerService(f).ownerActions.listStaffingProposals({})[0].proposalId).toBe(result.proposalId);
  }finally{dispose();await product.close();}
 });
 it('exposes Owner actions only behind the actual product boundary',async()=>{
  const f=await fixture(),saved=submit(f),product=await createDesktopProduct({store:f.store,stateDir:path.dirname(f.store.databasePath)});
  try{
   expect(()=>product.actions.listStaffingProposals({})).toThrow('owner-required');
   const list=product.invokeOwnerAction('listStaffingProposals',[{}]);expect(list[0].proposalId).toBe(saved.proposalId);
   const preview=product.invokeOwnerAction('previewStaffingProposal',[{proposalId:saved.proposalId}]);
   expect(product.invokeOwnerAction('confirmStaffingProposalDraft',[{proposalId:saved.proposalId,expectedPreviewDigest:preview.previewDigest,confirmed:true}]).profile.name).toBe('软件审核模板');
  }finally{await product.close();}
 });
});


describe('submission serialization across real Store connections',()=>{
 it.each(['revoke','template'])('revalidates %s committed by another Store immediately before acquiring the write lock',async(kind)=>{
  const f=await fixture(true),second=f.second;
  const input=selected(f.service.query(f.record,{keywords})),exec=f.store.db.exec.bind(f.store.db);let injected=false;
  const spy=vi.spyOn(f.store.db,'exec').mockImplementation(sql=>{
   if(sql==='BEGIN IMMEDIATE'&&!injected){injected=true;
    if(kind==='revoke')second.revokeNativeTextAuthorization(f.task.id,second.getNativeTextAuthorization(f.task.id).authorizationId);
    else createAgentTemplateService({db:second.db,isOwnerAction:()=>true,getSkills:()=>second.org.listSkills()}).registerAgentTemplate({templateId:'local:review',version:2,preset:f.preset});
   }
   return exec(sql);
  });
  try{
   expect(()=>f.service.submit(f.record,input)).toThrow(kind==='revoke'?'task-not-authorized':'stale');expect(injected).toBe(true);
   expect(second.db.prepare("SELECT 1 FROM sqlite_master WHERE name='workbench_staffing_proposals'").get()).toBeUndefined();
   expect(f.store.db.isTransaction).toBe(false);
  }finally{spy.mockRestore();second.close();}
 });
 it('holds the write reservation during revalidation, rejects a competing submit, then returns one id on retry',async()=>{
  const f=await fixture(true),second=f.second;
  second.db.exec('PRAGMA busy_timeout=1');const competing=createStaffingTemplateProposals({store:second});
  const input=selected(f.service.query(f.record,{keywords})),get=f.store.getNativeTextAuthorization.bind(f.store);let overlapped=false;
  const spy=vi.spyOn(f.store,'getNativeTextAuthorization').mockImplementation(id=>{
   if(!overlapped){overlapped=true;expect(f.store.db.isTransaction).toBe(true);
    expect(()=>competing.submit(f.record,input)).toThrow(/locked|busy/i);
    expect(()=>second.revokeNativeTextAuthorization(f.task.id,get(f.task.id).authorizationId)).toThrow(/locked|busy/i);
    expect(()=>second.db.prepare("UPDATE workbench_agent_templates SET digest='changed' WHERE template_id='local:review'").run()).toThrow(/locked|busy/i);
   }
   return get(id);
  });
  try{
   const first=f.service.submit(f.record,input);expect(overlapped).toBe(true);spy.mockRestore();
   expect(competing.submit(f.record,input).proposalId).toBe(first.proposalId);
   expect(second.db.prepare('SELECT count(*) AS n FROM workbench_staffing_proposals').get().n).toBe(1);
   expect(f.store.db.isTransaction).toBe(false);expect(second.db.isTransaction).toBe(false);
  }finally{spy.mockRestore();second.close();}
 });
 it('checks capacity inside the same transaction across Stores and rolls back without exceeding the cap',async()=>{
  const f=await fixture(true),first=submit(f),second=f.second;
  try{
   const row=second.db.prepare('SELECT * FROM workbench_staffing_proposals WHERE id=?').get(first.proposalId);
   const insert=second.db.prepare('INSERT INTO workbench_staffing_proposals VALUES(?,?,?,?,?)');
   second.db.exec('BEGIN IMMEDIATE');
   for(let i=1;i<999;i++)insert.run('fixture-'+i,'fixture-'+i,row.payload_json,row.payload_digest,row.created_at);
   second.db.exec('COMMIT');
   const p=f.service.query(f.record,{keywords:['专用验收']}),item=p.candidates.find(item=>item.templateId==='local:review');
   const next={keywords:['专用验收'],expectedProposalDigest:p.proposalDigest,templateId:item.templateId,version:item.version,digest:item.digest};
   f.service.submit(f.record,next);
   const other=createStaffingTemplateProposals({store:second}),p2=other.query(f.record,{keywords:['审核','专用验收']});
   expect(()=>other.submit(f.record,{...next,keywords:['审核','专用验收'],expectedProposalDigest:p2.proposalDigest})).toThrow('inbox-full');
   expect(second.db.prepare('SELECT count(*) AS n FROM workbench_staffing_proposals').get().n).toBe(1000);
   expect(other.submit(f.record,next).submitted).toBe(true);expect(second.db.isTransaction).toBe(false);
  }finally{second.close();}
 });
});
