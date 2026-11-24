import { createAgentSaveController } from '../src/client/agent-save-controller.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach,describe,it,expect,vi } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { createAgentSaveIntent } from '../src/shared/agent-save-intent.mjs';
import { agentInput,updateAgentInput } from '../src/client/schemas.mjs';
const resources=[];
function fixture(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agent-save-idempotency-')),a=new WorkbenchStore(dir),b=new WorkbenchStore(dir);resources.push({dir,a,b});return {dir,a,b};}
afterEach(()=>{for(const {dir,a,b} of resources.splice(0)){a.close();b.close();fs.rmSync(dir,{recursive:true,force:true});}});
const input=()=>({name:'合成成员',description:'明确职责',instructions:'只处理合成测试',requestId:randomUUID()});
describe('Agent create idempotent Owner saves',()=>{
 it('preserves strict codecs and legacy distinct creates',async()=>{
  const f=fixture(),payload=input();expect(agentInput().parse(payload).requestId).toBe(payload.requestId);
  expect(()=>updateAgentInput().parse({...payload,id:'agent',description:''})).toThrow();
  const {requestId,...old}=payload;const [a,b]=await Promise.all([f.a.createAgent(old),f.a.createAgent(old)]);expect(a.id).not.toBe(b.id);
 });
 it('serializes concurrent same-key requests on two real Stores into one Agent/profile/version/receipt',async()=>{
  const f=fixture(),payload=input();const results=await Promise.all([f.a.createAgent(payload),f.b.createAgent({...payload}),f.a.createAgent(payload)]);
  expect(new Set(results.map(item=>item.id)).size).toBe(1);
  for(const table of ['agents','workbench_agent_profiles','workbench_agent_profile_versions','workbench_agent_create_receipts'])
   expect(f.a.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n).toBe(1);
  expect(f.a.db.isTransaction).toBe(false);expect(f.b.db.isTransaction).toBe(false);
 });
 it('rejects a racing different payload for the same request without a second member',async()=>{
  const f=fixture(),payload=input();const outcomes=await Promise.allSettled([f.a.createAgent(payload),f.b.createAgent({...payload,name:'不同意图'})]);
  expect(outcomes.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  expect(outcomes.find(x=>x.status==='rejected').reason.message).toBe('agent-create-request-conflict');
  expect(f.a.db.prepare('SELECT count(*) AS n FROM agents').get().n).toBe(1);
 });
 it('returns the committed original after lost response and database reopen without overwriting later edits',async()=>{
  const f=fixture(),payload=input();const saved=await f.a.createAgent(payload); // Drop the response, as a broken transport would.
  await f.b.updateAgent({id:saved.id,name:'用户后来修改',description:saved.description});
  f.a.close();f.b.close();const reopened=new WorkbenchStore(f.dir);resources.find(x=>x.dir===f.dir).a=reopened;
  expect(await reopened.createAgent(payload)).toEqual(saved);
  expect(reopened.org.getAgent(saved.id).name).toBe('用户后来修改');
  expect(reopened.getAgentCreateReceipt(payload.requestId)).toEqual(saved);
  await expect(reopened.createAgent({...payload,description:'变更'})).rejects.toThrow('request-conflict');
 });
 it('rolls back files, member and receipt on profile failure, then permits a clean retry',async()=>{
  const f=fixture(),payload=input(),original=f.a.saveAgentProfile.bind(f.a);
  const spy=vi.spyOn(f.a,'saveAgentProfile').mockImplementation((...args)=>{original(...args);throw Error('injected-profile-failure');});
  await expect(f.a.createAgent(payload)).rejects.toThrow('injected-profile-failure');spy.mockRestore();
  expect(f.a.getAgentCreateReceipt(payload.requestId)).toBeNull();expect(f.a.db.prepare('SELECT count(*) AS n FROM agents').get().n).toBe(0);
  const files=fs.readdirSync(path.join(f.dir,'agent-profiles'),{recursive:true}).filter(name=>name.endsWith('.md'));expect(files).toEqual([]);
  expect((await f.a.createAgent(payload)).name).toBe(payload.name);
 });

 it('commits receipt and member atomically even when receipt insertion fails',async()=>{
  const f=fixture();await f.a.createAgent(input());
  f.a.db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON workbench_agent_create_receipts BEGIN SELECT RAISE(ABORT,'synthetic-receipt-failure'); END");
  const payload=input();await expect(f.a.createAgent(payload)).rejects.toThrow('synthetic-receipt-failure');
  for(const table of ['agents','workbench_agent_profiles','workbench_agent_profile_versions','workbench_agent_create_receipts'])
   expect(f.b.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n).toBe(1);
  expect(f.b.getAgentCreateReceipt(payload.requestId)).toBeNull();
  f.a.db.exec('DROP TRIGGER reject_receipt');expect((await f.b.createAgent(payload)).name).toBe(payload.name);
 });
 it('freezes keyed payload before asynchronous preparation',async()=>{
  const f=fixture(),payload={...input(),skillIds:[]};const first=f.a.createAgent(payload);
  payload.skillIds.push('mutated-after-call');const saved=await first;expect(saved.skillIds).toEqual([]);
  await expect(f.a.createAgent(payload)).rejects.toThrow('request-conflict');
 });
 it('accepts genuinely new request IDs and rejects malformed IDs',async()=>{
  const f=fixture(),payload=input(),first=await f.a.createAgent(payload),second=await f.a.createAgent({...payload,requestId:randomUUID()});expect(first.id).not.toBe(second.id);
  await expect(f.a.createAgent({...payload,requestId:''})).rejects.toThrow('invalid-agent-create-request-id');
 });
 it('keeps receipt readback Owner-only at the product boundary',async()=>{
  const f=fixture();ensureDefaultOrganization(f.a);const payload=input(),saved=await f.a.createAgent(payload),product=await createDesktopProduct({store:f.a,stateDir:f.dir});
  try{
   expect(()=>product.actions.getAgentCreateReceipt({requestId:payload.requestId})).toThrow('owner-required');
   expect(product.invokeOwnerAction('getAgentCreateReceipt',[{requestId:payload.requestId}])).toEqual(saved);
   expect(()=>product.invokeOwnerAction('getAgentCreateReceipt',[{requestId:payload.requestId,role:'owner'}])).toThrow();
  }finally{await product.close();}
 });
});
describe('stable client save intent',()=>{
 it('keeps the key across network errors/edited retries and only creates a new key after confirmed success',()=>{
  let n=0;const intent=createAgentSaveIntent(()=>`synthetic-request-${++n}`);
  const first=intent.prepare({name:'A',description:''},'management');
  expect(intent.prepare({description:'',name:'A'},'management')).toEqual(first);
  const edited=intent.prepare({name:'B'},'management');expect(edited.requestId).toBe(first.requestId);expect(intent.retry()).toEqual(edited);
  expect(()=>intent.prepare({name:'C'},'inline')).toThrow('尚未确认');
  intent.complete();expect(intent.prepare({name:'B'},'management').requestId).not.toBe(first.requestId);
 });
});

describe('reload-safe request identity',()=>{
 it('retains only request ID/origin across reload, finds committed result and never stores profile text',()=>{
  const map=new Map(),storage={getItem:key=>map.get(key),setItem:(key,value)=>map.set(key,value),removeItem:key=>map.delete(key)};
  const first=createAgentSaveIntent(()=> 'synthetic-request-reload',storage);
  const payload=first.prepare({name:'私密草稿',instructions:'不落入浏览器存储'},'management');
  expect([...map.values()].join()).not.toContain('私密');expect([...map.values()].join()).not.toContain('instructions');
  const restored=createAgentSaveIntent(()=> 'never-new-request',storage);expect(restored.receiptRequest().requestId).toBe(payload.requestId);
  expect(restored.hasPayload()).toBe(false);expect(()=>restored.retry()).toThrow('原草稿');
  expect(restored.prepare({name:'重新填写'},'management').requestId).toBe(payload.requestId);
  restored.complete();expect(map.size).toBe(0);
 });
 it('restores an assignment request only for its originating card without storing the Agent draft',()=>{
  const map=new Map(),storage={getItem:key=>map.get(key),setItem:(key,value)=>map.set(key,value),removeItem:key=>map.delete(key)};
  const first=createAgentSaveIntent(()=> 'synthetic-assignment-reload',storage);
  const original=first.prepare({name:'合成角色草稿'},'assignment','card-original');
  expect([...map.values()].join()).not.toContain('合成角色草稿');
  const restored=createAgentSaveIntent(()=> 'never-new-request',storage);
  expect(restored.cardId()).toBe('card-original');
  expect(()=>restored.prepare({name:'同项目另一张卡'},'assignment','card-other')).toThrow('尚未确认');
  expect(restored.prepare({name:'合成角色草稿'},'assignment','card-original').requestId).toBe(original.requestId);
 });
});

describe('client creation integration guards',()=>{
 it('shares one intent across creation entries, provides explicit recovery and preserves unsaved management edits',()=>{
  const source=fs.readFileSync(new URL('../src/client/Workbench.jsx',import.meta.url),'utf8');
  expect(source).toContain("origin:cardAssignmentOnly ? 'assignment' : 'inline'");expect(source).toContain("origin:'management'");
  expect(source).toContain('核对并重试原保存');expect(source).toContain("retryAgentSave('refresh')");expect(source).toContain('停止等待');
  expect(source).toContain('old?.id===null?{...old,id:agent.id}:old');
  expect(source).toContain('setWorkspace(workspaceWithDefaults(result.workspace))');expect(source).not.toContain('[...old.agents, saved]');
 });
});

const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
function saveHarness(f,options={}){
 const intent=createAgentSaveIntent(()=>randomUUID()),states=[],controller=createAgentSaveController({intent,onState:s=>states.push(s),...options});
 const adapter={createAgent:vi.fn(value=>f.a.createAgent(value)),getAgentCreateReceipt:vi.fn(value=>f.a.getAgentCreateReceipt(value.requestId)),getWorkspace:vi.fn(async()=>({agents:f.a.listAgents()}))};
 return {intent,states,controller,adapter};
}
describe('bounded Agent save state machine with real persisted members',()=>{
 it('reconciles a management save against the visible settings snapshot',async()=>{
  const f=fixture(),h=saveHarness(f);
  const readWorkspace=vi.fn(async()=>({ agents:f.a.listAgents(), handoffs:[], overviewHandoffs:[] }));
  const result=await h.controller.run(h.adapter,{ input:{ name:'合成设置成员' }, origin:'management', readWorkspace });
  expect(result.agent).toMatchObject({ name:'合成设置成员', status:'enabled' });
  expect(result.workspace.overviewHandoffs).toEqual([]);
  expect(readWorkspace).toHaveBeenCalledOnce();
  expect(h.adapter.getWorkspace).not.toHaveBeenCalled();
  expect(h.intent.pending()).toBe(false);
 });
 it('ends a permanent wait after actual commit, refreshes read-only, and ignores the late original response',async()=>{
  const f=fixture(),h=saveHarness(f,{waitMs:50}),committed=deferred(),response=deferred();
  h.adapter.createAgent.mockImplementation(async value=>{const saved=await f.a.createAgent(value);committed.resolve(saved);return response.promise;});
  const pending=h.controller.run(h.adapter,{input:{name:'合成迟到'},origin:'management'});
  const rejected=expect(pending).rejects.toThrow('仅停止本地等待');const saved=await committed.promise;await rejected;
  expect(h.states.at(-1)).toBe('unknown');expect(h.intent.pending()).toBe(true);
  expect(h.adapter.getWorkspace).not.toHaveBeenCalled();
  const fresh=await h.controller.run(h.adapter,{mode:'refresh'});expect(fresh.agent.id).toBe(saved.id);expect(h.adapter.createAgent).toHaveBeenCalledTimes(1);
  response.resolve(saved);await new Promise(r=>setTimeout(r,0));expect(h.adapter.getWorkspace).toHaveBeenCalledTimes(1);expect(h.states.at(-1)).toBe('resolved');
  expect(f.a.listAgents()).toHaveLength(1);
 });
 it('manual stop during receipt read never falls through to a delayed create; refresh remains available',async()=>{
  const f=fixture(),h=saveHarness(f),receipt=deferred();h.intent.prepare({name:'合成停止'},'inline');h.adapter.getAgentCreateReceipt.mockImplementationOnce(()=>receipt.promise);
  const pending=h.controller.run(h.adapter,{mode:'retry'}),rejected=expect(pending).rejects.toThrow('服务端请求未被取消');h.controller.stop();await rejected;
  receipt.resolve(null);await new Promise(r=>setTimeout(r,0));expect(h.adapter.createAgent).not.toHaveBeenCalled();
  await expect(h.controller.run(h.adapter,{mode:'refresh'})).rejects.toThrow('尚未查到');expect(h.adapter.createAgent).not.toHaveBeenCalled();expect(h.intent.pending()).toBe(true);
 });
 it.each(['inline','management'])('ordinary %s creation reconciles replay against current edits instead of historical response',async origin=>{
  const f=fixture(),h=saveHarness(f),payload={name:'原名称'},keyed=h.intent.prepare(payload,origin),saved=await f.a.createAgent(keyed);
  await f.b.updateAgent({id:saved.id,name:'当前名称',description:'当前说明'});
  const result=await h.controller.run(h.adapter,{input:payload,origin});expect(result.agent.name).toBe('当前名称');expect(result.agent.description).toBe('当前说明');expect(f.a.listAgents()).toHaveLength(1);
 });
 it.each(['inline','management','retry','refresh'])('%s never resurrects a retired member from its receipt',async route=>{
  const f=fixture(),h=saveHarness(f),origin=route==='inline'?'inline':'management',payload={name:'已停用合成人员'},saved=await f.a.createAgent(h.intent.prepare(payload,origin));
  f.b.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(saved.id);
  const result=await h.controller.run(h.adapter,['inline','management'].includes(route)?{input:payload,origin}:{mode:route});
  expect(result.agent).toBeNull();expect(result.workspace.agents).toEqual([]);expect(h.states.at(-1)).toBe('unavailable');expect(h.intent.pending()).toBe(true);
  expect(f.a.org.getAgent(saved.id).status).toBe('disabled');
 });
 it('blocks an absent member and prevents a late workspace read from resolving a newer attempt',async()=>{
  const f=fixture(),h=saveHarness(f),saved=await f.a.createAgent(h.intent.prepare({name:'合成缺失'},'management'));
  h.adapter.getWorkspace.mockResolvedValueOnce({agents:[]});expect((await h.controller.run(h.adapter,{mode:'refresh'})).agent).toBeNull();
  const delayed=deferred(),reading=deferred();h.adapter.getWorkspace.mockImplementationOnce(()=>{reading.resolve();return delayed.promise;});
  const pending=h.controller.run(h.adapter,{mode:'refresh'}),rejected=expect(pending).rejects.toThrow('仅停止本地等待');await reading.promise;h.controller.stop();await rejected;
  const newer=await h.controller.run(h.adapter,{mode:'refresh'});expect(newer.agent.id).toBe(saved.id);delayed.resolve({agents:[]});await new Promise(r=>setTimeout(r,0));expect(h.states.at(-1)).toBe('resolved');
 });
 it('disposal rejects local waiting and prevents all later reconciliation',async()=>{
  const f=fixture(),h=saveHarness(f),delay=deferred();h.adapter.createAgent.mockImplementation(()=>delay.promise);
  const pending=h.controller.run(h.adapter,{input:{name:'合成离开'},origin:'inline'}),rejected=expect(pending).rejects.toThrow('仅停止本地等待');h.controller.dispose();await rejected;
  delay.resolve({id:'late'});await new Promise(r=>setTimeout(r,0));expect(h.adapter.getWorkspace).not.toHaveBeenCalled();expect(h.intent.pending()).toBe(true);
 });
});
