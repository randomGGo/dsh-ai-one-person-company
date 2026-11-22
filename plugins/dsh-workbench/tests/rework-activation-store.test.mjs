import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fixtures=[];
afterEach(async()=>{for(const f of fixtures.splice(0)){f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}await new Promise(r=>setImmediate(r));});
async function fixture() {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rework-runtime-store-')), store=new WorkbenchStore(dir),f={dir,store};fixtures.push(f);
 store.db.exec('CREATE TABLE archive_workspace_card_links (card_id TEXT,rel_path TEXT,created_at TEXT)');
 let card=store.saveCard({title:'Synthetic only',projectName:'Synthetic'});
 const agent=await store.createAgent({name:'Synthetic worker',projectName:'Synthetic'}),reviewer=await store.createAgent({name:'Synthetic reviewer',projectName:'Synthetic'});
 card=store.saveCard({...card,responsibleAgentId:agent.id});
 const child=store.createHandoff({requestId:randomUUID(),goal:'Synthetic task',cardId:card.id,agentId:agent.id});
 const other=store.createHandoff({requestId:randomUUID(),goal:'Unrelated task',cardId:card.id,agentId:agent.id});
 const receipt={synthetic:true},scope={synthetic:true,handoffId:child.id};
 store.db.exec(`CREATE TABLE workbench_recovered_review_rework_approvals(receipt_id TEXT PRIMARY KEY,receipt_json TEXT,receipt_digest TEXT);
 CREATE TABLE workbench_recovered_review_rework_scopes(receipt_id TEXT PRIMARY KEY,handoff_id TEXT UNIQUE,scope_json TEXT,scope_digest TEXT);
 CREATE TABLE workbench_recovered_review_rework_revocations(receipt_id TEXT PRIMARY KEY);`);
 store.db.prepare('INSERT INTO workbench_recovered_review_rework_approvals VALUES (?,?,?)').run('receipt',JSON.stringify(receipt),hash(receipt));
 store.db.prepare('INSERT INTO workbench_recovered_review_rework_scopes VALUES (?,?,?,?)').run('receipt',child.id,JSON.stringify(scope),hash(scope));
 const route={provider:'synthetic-provider',model:'synthetic-model',modelSelection:{source:'dsh-default',selection:null}};
 const preview={receiptId:'receipt',receiptDigest:hash(receipt),scopeDigest:hash(scope),handoffId:child.id,
 target:{rootHandoffId:child.id,stepId:'synthetic',targetAttempt:2},participants:{executor:{...route,agentId:agent.id},reviewer:{...route,agentId:reviewer.id}},
 workspaceSelection:{workspaceId:'synthetic-workspace',workspacePath:dir,workspaceCanonicalPath:fs.realpathSync.native(dir),permissionPreset:'workspace-write',presetSpec:{sandbox:'workspace-write',approval:'ask'}},
 additionalBudgets:{executorModelRequests:2,reviewerModelRequests:1},expiresAt:Date.now()+60000};preview.activationPreviewDigest=hash(preview);
 let valid=true;const runtime=store.createRecoveredReworkRuntime({validateActivation:()=>valid});
 const activate=()=>runtime.activate({preview,expectedDigest:preview.activationPreviewDigest,confirmed:true,validateCurrent:()=>structuredClone(preview)});
 return Object.assign(f,{child,other,agent,route,preview,runtime,activate,invalidate:()=>{valid=false;}});
}
function claim(f) {
 const a=f.runtime.getActivation('receipt'),s=f.runtime.schedulerStore(a.activationId);
 const child=s.claimNextQueuedExecution('synthetic-request','synthetic-session',f.child.id);
 expect(child.execution.status).toBe('starting');
 s.setHandoffExecutionModelSelection(child.id,'synthetic-request','synthetic-session',f.route.modelSelection);
 s.recordAgentSession({employeeId:f.agent.id,taskId:child.id,handoffId:child.id,sessionId:'synthetic-session',scopeDigest:'a'.repeat(64),modelSelection:f.route.modelSelection});
 s.markHandoffPromptIntent(child.id,'synthetic-request','synthetic-session',f.runtime.findTask(child.id).nativeId);
 s.markHandoffRunning(child.id);return s;
}
const request={sessionId:'synthetic-session',requestId:'synthetic-request',provider:'synthetic-provider',model:'synthetic-model'};
describe('dedicated rework Store capability',()=>{
 it('atomically activates once, keeps ordinary commands denied, and exposes no Store or grant mutation interface',async()=>{
  const f=await fixture(),a=f.activate(),s=f.runtime.schedulerStore(a.activationId);
  expect(f.activate().activationId).toBe(a.activationId);
  expect(f.store.getHandoff(f.child.id).execution.status).toBe('queued');
  expect(f.store.getNativeTextAuthorization(f.child.id).modelRequests).toBe(0);
  expect(()=>f.store.queueHandoffExecution(f.child.id)).toThrow('reservation-not-executable');
  expect(()=>f.store.issueNativeTextAuthorization({handoffId:f.child.id})).toThrow('reservation-not-executable');
  expect(s.db).toBeUndefined();expect(s.transaction).toBeUndefined();expect(s.issueNativeTextAuthorization).toBeUndefined();
  expect(()=>s.markHandoffRunning(f.other.id)).toThrow();expect(()=>s.getHandoff(f.other.id)).toThrow();
 });
 it('keeps a facade model callback inside its own activation while the original Store validates both',async()=>{
  const f=await fixture(),a=f.activate(),facadeA=f.runtime.schedulerStore(a.activationId);
  const scope={synthetic:true,handoffId:f.other.id},receipt={synthetic:true,second:true};
  f.store.db.prepare('INSERT INTO workbench_recovered_review_rework_approvals VALUES (?,?,?)').run('second',JSON.stringify(receipt),hash(receipt));
  f.store.db.prepare('INSERT INTO workbench_recovered_review_rework_scopes VALUES (?,?,?,?)').run('second',f.other.id,JSON.stringify(scope),hash(scope));
  const preview={...f.preview,receiptId:'second',receiptDigest:hash(receipt),scopeDigest:hash(scope),handoffId:f.other.id};
  delete preview.activationPreviewDigest;preview.activationPreviewDigest=hash(preview);
  const b=f.runtime.activate({preview,expectedDigest:preview.activationPreviewDigest,confirmed:true,validateCurrent:()=>structuredClone(preview)});
  const facadeB=f.runtime.schedulerStore(b.activationId),id=f.other.id;
  facadeB.claimNextQueuedExecution(request.requestId,request.sessionId,id);
  facadeB.setHandoffExecutionModelSelection(id,request.requestId,request.sessionId,f.route.modelSelection);
  facadeB.recordAgentSession({employeeId:f.agent.id,taskId:id,handoffId:id,sessionId:request.sessionId,scopeDigest:'b'.repeat(64),modelSelection:f.route.modelSelection});
  facadeB.markHandoffPromptIntent(id,request.requestId,request.sessionId,f.runtime.findTask(id).nativeId);
  facadeB.markHandoffRunning(id);
  expect(f.runtime.getActivation('second').tasks).toHaveLength(1);
  expect(facadeA.authorizeNativeModelRoute(request).authorized).toBe(false);
  expect(facadeA.authorizeNativeModelRequest(request).authorized).toBe(false);
  expect(f.runtime.getActivation('second').executorUsed).toBe(0);
  expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(true);
  expect(f.runtime.getActivation('second').executorUsed).toBe(1);
 });
 it('rejects metric writes without changing card or running execution but permits an empty-metric result',async()=>{
  const f=await fixture();f.activate();const facade=claim(f);
  const cards=()=>f.store.db.prepare('SELECT * FROM workbench_cards ORDER BY id').all();
  const before=cards();
  expect(()=>facade.completeHandoffExecution(f.child.id,request.sessionId,{summary:'Synthetic metric attempt',metrics:[{id:'synthetic-metric',value:5}]},request.requestId)).toThrow('rework-metrics-write-forbidden');
  expect(cards()).toEqual(before);
  expect(f.store.getHandoff(f.child.id).execution.status).toBe('running');
  expect(f.store.getHandoff(f.child.id).execution.result).toBeNull();
  facade.completeHandoffExecution(f.child.id,request.sessionId,{summary:'Synthetic file-only result',metrics:[]},request.requestId);
  expect(f.store.getHandoff(f.child.id).execution.status).toBe('completed');
  expect(cards()).toEqual(before);
 });
 it('counts real Native gate requests through the original Store and enforces role budget',async()=>{
  const f=await fixture();f.activate();claim(f);
  expect(f.store.authorizeNativeModelRoute(request).authorized).toBe(true);
  expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(true);
  expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(true);
  expect(f.store.authorizeNativeModelRequest(request).authorized).toBe(false);
  expect(f.runtime.getActivation('receipt')).toMatchObject({executorUsed:2,reviewerUsed:0});
  expect(f.store.getNativeTextAuthorization(f.child.id).modelRequests).toBe(2);
 });
 it.each(['revocation','expiry','evidence'])('fails closed after %s without adding model usage',async kind=>{
  const f=await fixture();f.activate();claim(f);
  if(kind==='revocation')f.store.db.prepare('INSERT INTO workbench_recovered_review_rework_revocations VALUES (?)').run('receipt');
  if(kind==='expiry')f.store.db.prepare('UPDATE workbench_recovered_rework_activations SET expires_at=?').run(Date.now()-1);
  if(kind==='evidence')f.invalidate();
  expect(f.store.authorizeNativeModelRequest(request)).toMatchObject({authorized:false});
  expect(f.runtime.getActivation('receipt').executorUsed).toBe(0);
 });
 it('rolls back the whole activation when its authoritative validator refuses after receipt validation',async()=>{
  const f=await fixture();f.invalidate();
  expect(()=>f.activate()).toThrow('evidence-stale');
  expect(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_recovered_rework_activations'").get()).toBeUndefined();
  expect(f.store.getNativeTextAuthorization(f.child.id)).toBeNull();
  expect(f.store.getHandoff(f.child.id).execution.queue).toBeNull();
 });
 it('denies damaged role budgets and exact tool proof mismatches',async()=>{
  const f=await fixture();f.activate();claim(f);
  expect(f.store.validateRecoveredReworkTask({handoffId:f.child.id,sessionId:'synthetic-session',requestId:'synthetic-request'})).toMatchObject({role:'executor',attempt:2});
  expect(()=>f.store.validateRecoveredReworkTask({handoffId:f.child.id,sessionId:'wrong',requestId:'synthetic-request'})).toThrow();
  f.store.db.prepare('UPDATE workbench_recovered_rework_activations SET executor_max=4').run();
  expect(f.store.authorizeNativeModelRequest(request)).toMatchObject({authorized:false});
  expect(f.store.getNativeTextAuthorization(f.child.id).modelRequests).toBe(0);
 });
 it('blocks persisted activation and revokes leaf on Store reopen without replay',async()=>{
  const f=await fixture();f.activate();const id=f.runtime.getActivation('receipt').activationId;
  f.store.close();f.store=new WorkbenchStore(f.dir);
  expect(f.store.db.prepare('SELECT status FROM workbench_recovered_rework_activations WHERE activation_id=?').get(id).status).toBe('blocked');
  expect(f.store.getNativeTextAuthorization(f.child.id).revokedAt).toBeTruthy();
  expect(()=>f.store.queueHandoffExecution(f.child.id)).toThrow('reservation-not-executable');
  expect(f.store.getHandoff(f.child.id).execution.sessionId).toBeNull();
 });
});
