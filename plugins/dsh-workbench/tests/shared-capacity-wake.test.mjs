import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WorkbenchStore } from '../src/host/store.mjs';
import { HandoffScheduler } from '../src/host/scheduler.mjs';
import { HandoffExecutor } from '../src/host/execution.mjs';
const schedulers=[];
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fixtures=[];
afterEach(async()=>{for(const s of schedulers.splice(0))s.close();for(const f of fixtures.splice(0)){f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}await new Promise(r=>setImmediate(r));});
async function fixture() {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rework-runtime-store-')), store=new WorkbenchStore(dir,{syntheticExecutionIsolation:()=>true}),f={dir,store};fixtures.push(f);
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

const tick=()=>new Promise(r=>setImmediate(r));
async function settle(){for(let i=0;i<8;i++)await tick();}
function scheduler(store,started=[]){const s=new HandoffScheduler({store,runClaimed:async h=>{started.push(h.id);store.markHandoffRunning(h.id);}});schedulers.push(s);return s;}
async function occupied(){const f=await fixture(),starts=[];f.a=scheduler(f.store,starts);f.store.queueHandoffExecution(f.other.id);await f.a.pump();await settle();f.activation=f.activate();f.facade=f.runtime.schedulerStore(f.activation.activationId);expect(f.facade.subscribeExecutionCapacity).toBeUndefined();expect(f.facade.notifyExecutionCapacityChanged).toBeUndefined();f.starts=[];f.b=scheduler(f.facade,f.starts);await f.b.pump();expect(f.starts).toEqual([]);return f;}
describe('shared capacity wake after committed release',()=>{
 it('checks an empty queue without aggregating historical slot counts',async()=>{
  const f=await fixture();
  const unsubscribe=f.store.subscribeExecutionCapacity(()=>{});
  const counts=vi.spyOn(f.store,'executionSlotCounts');
  try {
   expect(f.store.nextQueuedHandoffId()).toBeNull();
   expect(counts).not.toHaveBeenCalled();
   expect(f.store.getExecutionSettings()).toEqual({maxConcurrent:1,activeCount:0,parkedCount:0});
   expect(counts).toHaveBeenCalledOnce();
  } finally {unsubscribe();counts.mockRestore();}
 });
 it('counts a reserved rework task as queued until it is no longer eligible for launch', async () => {
   const f = await fixture();
   f.activate();
   const executor = new HandoffExecutor({ store: f.store, sessionController: {}, cwd: f.dir });
   try {
     expect(f.store.getHandoff(f.child.id).execution.queue.state).toBe('queued');
     expect(executor.getUpdateMaintenanceActivity().hasQueuedHandoffs).toBe(true);
     f.store.stopRecoveredReworkActivation('receipt', 'revoked');
     expect(executor.getUpdateMaintenanceActivity().hasQueuedHandoffs).toBe(false);
   } finally {
     await executor.dispose();
   }
 });
 it('checks both ordinary and reserved queues at capacity without aggregating slot summaries', async () => {
   const f = await occupied();
   const next = f.store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic queued task', cardId: f.other.cardId, agentId: f.agent.id });
   f.store.queueHandoffExecution(next.id);
   await settle();
   const counts = vi.spyOn(f.store, 'executionSlotCounts');
   try {
     await f.a.pump();
     await f.b.pump();
     expect(f.store.getHandoff(next.id).execution.queue.state).toBe('queued');
     expect(f.store.getHandoff(f.child.id).execution.queue.state).toBe('queued');
     expect(counts).not.toHaveBeenCalled();
   } finally {
     counts.mockRestore();
   }
 });
 it('releases the tentative slot if the session binding read fails before claiming', async () => {
   const { store, other, agent } = await fixture();
   const next = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic next task', cardId: other.cardId, agentId: agent.id });
   store.queueHandoffExecution(other.id);
   store.queueHandoffExecution(next.id);
   const started = [];
   const runner = scheduler(store, started);
   const sessionChoice = vi.spyOn(store, 'getManagedSessionReuseSessionIdForClaim')
     .mockImplementationOnce(() => { throw new Error('synthetic-binding-read-failed'); });
   try {
     await expect(runner.pump()).rejects.toThrow('synthetic-binding-read-failed');
     expect(store.getHandoff(other.id).execution.queue.state).toBe('queued');
     expect(store.claimedHandoffIds()).toEqual([]);
     runner.cancel(other.id);
     await settle();
     expect(started).toEqual([next.id]);
   } finally {
     sessionChoice.mockRestore();
   }
 });
 it('merges local and shared wakeups for cancellation, completion, and a higher limit', async () => {
   const { store, other, agent } = await fixture();
   const next = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic completion', cardId: other.cardId, agentId: agent.id });
   const runner = scheduler(store);
   const readHead = vi.spyOn(store, 'nextQueuedHandoffId');
   const scans = {};
   try {
     store.queueHandoffExecution(other.id);
     runner.cancel(other.id);
     await settle();
     scans.cancellation = readHead.mock.calls.length;

     store.queueHandoffExecution(next.id);
     const running = store.claimNextQueuedExecution('completion-request', 'completion-session', next.id);
     readHead.mockClear();
     store.completeHandoffExecution(next.id, running.execution.sessionId, { summary: 'Synthetic done', metrics: [] });
     await runner.terminal(next.id);
     await settle();
     scans.completion = readHead.mock.calls.length;

     readHead.mockClear();
     store.setExecutionConcurrency(2);
     await runner.pump();
     await settle();
     scans.higherLimit = readHead.mock.calls.length;

     expect(scans).toEqual({ cancellation: 1, completion: 1, higherLimit: 1 });
   } finally { readHead.mockRestore(); }
 });
 it('still wakes when capacity changes after a local scan but before notification delivery', async () => {
   const { store, other, agent } = await fixture();
   store.queueHandoffExecution(other.id);
   const running = store.claimNextQueuedExecution('occupy-request', 'occupy-session', other.id);
   const next = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic next launch', cardId: other.cardId, agentId: agent.id });
   store.queueHandoffExecution(next.id);
   const started = [];
   const runner = scheduler(store, started);
   const localWake = runner.terminal();
   expect(store.getHandoff(next.id).execution.status).toBe('queued');
   store.completeHandoffExecution(other.id, running.execution.sessionId, { summary: 'Synthetic done', metrics: [] });
   await localWake;
   await settle();
   expect(started).toEqual([next.id]);
 });
 it('automatically wakes a separate scope facade when an ordinary task releases the only slot',async()=>{
  const f=await occupied();f.store.completeHandoffExecution(f.other.id,f.store.getHandoff(f.other.id).execution.sessionId,{summary:'Synthetic done',metrics:[]});
  await settle();expect(f.starts).toEqual([f.child.id]);expect(f.store.claimedHandoffIds()).toEqual([f.child.id]);
 });
 it('skips reserved queue entries without pausing them or blocking ordinary tasks',async()=>{
  const f=await occupied();const c=f.store.createHandoff({requestId:randomUUID(),goal:'Ordinary C',cardId:f.other.cardId,agentId:f.agent.id});f.store.queueHandoffExecution(c.id);
  expect(f.store.nextQueuedHandoffId()).toBe(c.id);expect(f.store.getHandoff(f.child.id).execution.queue.state).toBe('queued');
  f.store.failHandoffExecution(f.other.id,'Synthetic failure');await settle();
  expect(f.store.claimedHandoffIds()).toHaveLength(1);
  const first=f.store.claimedHandoffIds()[0];f.store.failHandoffExecution(first,'Synthetic release');await settle();
  expect(f.store.getHandoff(f.child.id).execution.queue.state).not.toBe('queued_paused');
  expect(f.starts).toEqual([f.child.id]);
 });
 it('wakes after a pre-prompt claim is released but never resumes its paused queue',async()=>{
  const f=await fixture();f.store.queueHandoffExecution(f.other.id);
  f.store.claimNextQueuedExecution('unstarted-request','unstarted-session',f.other.id);
  const a=f.activate(),starts=[],b=scheduler(f.runtime.schedulerStore(a.activationId),starts);await b.pump();
  expect(starts).toEqual([]);
  f.store.releaseUnstartedExecutionClaim(f.other.id,'unstarted-request','unstarted-session');
  await settle();expect(starts).toEqual([f.child.id]);expect(f.store.getHandoff(f.other.id).execution.queue.state).toBe('queued_paused');
 });
 it('coalesces notifications, isolates listeners, and honors unsubscribe before delivery',async()=>{
  const f=await fixture();let hits=0,removed=0;f.store.subscribeExecutionCapacity(()=>{throw Error('synthetic');});f.store.subscribeExecutionCapacity(async()=>{throw Error('async synthetic');});f.store.subscribeExecutionCapacity(()=>hits++);
  const off=f.store.subscribeExecutionCapacity(()=>removed++);for(let i=0;i<20;i++)f.store.notifyExecutionCapacityChanged();off();await tick();expect(hits).toBe(1);expect(removed).toBe(0);
 });
 it('never sends capacity events to another Store instance',async()=>{
  const a=await fixture(),b=await fixture();let hits=0;b.store.subscribeExecutionCapacity(()=>hits++);a.store.notifyExecutionCapacityChanged();await tick();expect(hits).toBe(0);
 });
 it('does not notify or start on rollback, but starts once after concurrency increases',async()=>{
  const f=await occupied();let hits=0;f.store.subscribeExecutionCapacity(()=>hits++);
  expect(()=>f.store.transaction(()=>{f.store.db.prepare("UPDATE workbench_handoffs SET execution_status='failed' WHERE id=?").run(f.other.id);throw Error('rollback');})).toThrow('rollback');
  await settle();expect(hits).toBe(0);expect(f.starts).toEqual([]);
  f.store.setExecutionConcurrency(2);for(let i=0;i<10;i++)f.store.notifyExecutionCapacityChanged();await settle();expect(f.starts).toEqual([f.child.id]);expect(f.store.claimedHandoffIds()).toHaveLength(2);
 });
 it.each(['revoke','close','cancel','expiry'])('does not start a waiting scope after %s before a wake',async kind=>{
  const f=await occupied();
  if(kind==='revoke')f.store.stopRecoveredReworkActivation('receipt','revoked');
  if(kind==='close')f.b.close();
  if(kind==='cancel')f.b.cancel(f.child.id);
  if(kind==='expiry')f.store.db.prepare('UPDATE workbench_recovered_rework_activations SET expires_at=?').run(Date.now()-1);
  f.store.failHandoffExecution(f.other.id,'Synthetic release');await settle();expect(f.starts).toEqual([]);
  if(kind==='close')expect(f.store.getHandoff(f.other.id).execution.status).toBe('failed');
 });
 it('discards already scheduled notifications when the Store closes',async()=>{
  const f=await fixture();let hits=0;f.store.subscribeExecutionCapacity(()=>hits++);
  f.store.notifyExecutionCapacityChanged();f.store.close();await tick();expect(hits).toBe(0);
 });
 it('a scope scheduler close pauses only itself, leaving another waiting scope available',async()=>{
  const f=await occupied();
  const child=f.store.createHandoff({requestId:randomUUID(),goal:'Second scope',cardId:f.other.cardId,agentId:f.agent.id});
  const receipt={synthetic:'second'},scope={synthetic:true,handoffId:child.id};
  f.store.db.prepare('INSERT INTO workbench_recovered_review_rework_approvals VALUES (?,?,?)').run('second',JSON.stringify(receipt),hash(receipt));
  f.store.db.prepare('INSERT INTO workbench_recovered_review_rework_scopes VALUES (?,?,?,?)').run('second',child.id,JSON.stringify(scope),hash(scope));
  const preview={...f.preview,receiptId:'second',receiptDigest:hash(receipt),scopeDigest:hash(scope),handoffId:child.id};
  delete preview.activationPreviewDigest;preview.activationPreviewDigest=hash(preview);
  const a=f.runtime.activate({preview,expectedDigest:preview.activationPreviewDigest,confirmed:true,validateCurrent:()=>structuredClone(preview)});
  const started=[],c=scheduler(f.runtime.schedulerStore(a.activationId),started);await c.pump();
  f.b.close();expect(f.store.getHandoff(child.id).execution.queue.state).toBe('queued');
  f.store.failHandoffExecution(f.other.id,'Synthetic release');await settle();expect(started).toEqual([child.id]);expect(f.starts).toEqual([]);
 });
 it('contains a rejected coalesced repump when scope evidence expires during a notification burst',async()=>{
  const f=await occupied();f.store.failHandoffExecution(f.other.id,'Synthetic release');f.invalidate();
  const first=f.b.pump().catch(()=>{}),second=f.b.pump().catch(()=>{});
  for(let i=0;i<10;i++)f.store.notifyExecutionCapacityChanged();
  await Promise.all([first,second]);await settle();expect(f.starts).toEqual([]);
 });
 it('keeps restart-blocked activation and paused queues dormant under notifications',async()=>{
  const f=await occupied();f.a.close();f.b.close();f.store.close();f.store=new WorkbenchStore(f.dir);
  const starts=[],s=scheduler(f.store,starts);f.store.notifyExecutionCapacityChanged();await settle();expect(starts).toEqual([]);
  expect(f.store.getHandoff(f.child.id).execution.queue.state).not.toBe('queued');
 });
});
