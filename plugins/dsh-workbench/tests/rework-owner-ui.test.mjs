import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createReworkUiController, reworkBounds } from '../src/client/rework-ui-model.mjs';
import { RecoveredReviewReworkView } from '../src/client/RecoveredReviewReworkPanel.jsx';
const future = Date.now()+600000;
afterEach(() => vi.useRealTimers());
function fixture(options = {}) {
  let receipt = null;
  const api = {
    getRecoveredReviewReworkState: vi.fn(async()=>({receipt})),
    previewRecoveredReviewRework: vi.fn(async()=>({previewDigest:'p'})),
    approveRecoveredReviewRework: vi.fn(async()=>{receipt={receiptId:'r',status:'approval-only',expiresAt:future};return receipt;}),
    reserveRecoveredReviewRework: vi.fn(async()=>{receipt={...receipt,status:'reserved_not_activated'};}),
    previewRecoveredReviewReworkActivation: vi.fn(async()=>({receiptId:'r',activationPreviewDigest:'a',expiresAt:future})),
    activateRecoveredReviewRework: vi.fn(async()=>{receipt={...receipt,status:'active'};}),
    revokeRecoveredReviewRework: vi.fn(async()=>{receipt={...receipt,status:'revoked'};}),
  };
  const changes=[];const controller=createReworkUiController({api,handoffId:'root',stepId:'step',onChange:s=>changes.push(s),uuid:()=> 'unique-request', ...options});
  return {api,controller,changes,setReceipt:value=>{receipt=value;}};
}
const approval={executor:'2',reviewer:'3',minutes:'60',confirmed:true};
describe('explicit recovered rework UI actions',()=>{
  it('bounds a permanently pending read and allows a fresh read without accepting its late response',async()=>{
    vi.useFakeTimers(); const {api,controller:c}=fixture({waitMs:100}); let late;
    api.getRecoveredReviewReworkState.mockImplementationOnce(()=>new Promise(resolve=>{late=resolve;}));
    const waiting=c.refresh(); await vi.advanceTimersByTimeAsync(101); expect(await waiting).toBe(false);
    expect(c.getState()).toMatchObject({unknown:true,loading:false}); expect(c.getState().error).toContain('未取消实际任务');
    await c.refresh(); expect(c.getState().unknown).toBe(false);
    late({receipt:{receiptId:'obsolete',status:'active'}}); await Promise.resolve();await Promise.resolve();
    expect(c.getState().receipt).toBeNull();
  });
  it('stopping a pending write unlocks only observation and prevents a late RPC from chaining',async()=>{
    const {api,controller:c,setReceipt}=fixture();setReceipt({receiptId:'r',status:'approval-only',expiresAt:future});await c.refresh();let late;
    api.reserveRecoveredReviewRework.mockImplementationOnce(()=>new Promise(resolve=>{late=resolve;}));
    const pending=c.prepare(); c.stopWaiting();expect(await pending).toBe(false);
    expect(c.getState()).toMatchObject({unknown:true,loading:false});await c.start(true);expect(api.activateRecoveredReviewRework).not.toHaveBeenCalled();
    setReceipt({receiptId:'r',status:'reserved_not_activated',expiresAt:future});await c.refresh();
    late({});await Promise.resolve();await Promise.resolve();
    expect(api.previewRecoveredReviewReworkActivation).not.toHaveBeenCalled();expect(c.getState().receipt.status).toBe('reserved_not_activated');
    expect(api.revokeRecoveredReviewRework).not.toHaveBeenCalled();
  });
  it('isolates late responses and writes across root and step controllers',async()=>{
    const a=fixture({handoffId:'root-A',stepId:'step-A'}),b=fixture({handoffId:'root-B',stepId:'step-B'});let late;
    a.api.getRecoveredReviewReworkState.mockImplementationOnce(()=>new Promise(resolve=>{late=resolve;}));
    const pending=a.controller.refresh();a.controller.dispose();await pending;
    await b.controller.refresh();await b.controller.preview();await b.controller.approve(approval);
    late({receipt:{receiptId:'receipt-A'}});await Promise.resolve();await Promise.resolve();
    expect(b.api.getRecoveredReviewReworkState).toHaveBeenCalledWith({handoffId:'root-B',stepId:'step-B'});
    expect(b.api.approveRecoveredReviewRework).toHaveBeenCalledWith(expect.objectContaining({handoffId:'root-B',stepId:'step-B'}));
    expect(b.controller.getState().receipt.receiptId).toBe('r');expect(a.api.approveRecoveredReviewRework).not.toHaveBeenCalled();
  });

  it('reads on refresh only; each write and activation needs its own action and confirmation',async()=>{
    const {api,controller:c}=fixture();
    await c.refresh(); expect(api.approveRecoveredReviewRework).not.toHaveBeenCalled();
    await c.preview(); await c.approve({...approval,confirmed:false});expect(api.approveRecoveredReviewRework).not.toHaveBeenCalled();
    await c.approve(approval);expect(api.approveRecoveredReviewRework).toHaveBeenCalledWith(expect.objectContaining({handoffId:'root',stepId:'step',requestId:'unique-request',executorModelRequests:2,reviewerModelRequests:3}));
    expect(api.reserveRecoveredReviewRework).not.toHaveBeenCalled();expect(api.activateRecoveredReviewRework).not.toHaveBeenCalled();
    await c.prepare();expect(api.reserveRecoveredReviewRework).toHaveBeenCalledTimes(1);expect(api.activateRecoveredReviewRework).not.toHaveBeenCalled();
    await c.start(false);expect(api.activateRecoveredReviewRework).not.toHaveBeenCalled();
    await c.start(true);expect(api.activateRecoveredReviewRework).toHaveBeenCalledWith({receiptId:'r',expectedActivationPreviewDigest:'a',confirmed:true});
    await c.start(true);expect(api.activateRecoveredReviewRework).toHaveBeenCalledTimes(1);
    await c.revoke(false);expect(api.revokeRecoveredReviewRework).not.toHaveBeenCalled();
    await c.revoke(true);expect(c.getState().receipt.status).toBe('revoked');
  });
  it('refresh recovers a saved reservation without recreating or automatically starting it',async()=>{
    const {api,controller:c,setReceipt}=fixture();setReceipt({receiptId:'r',status:'reserved_not_activated',expiresAt:future});
    await c.refresh();await c.prepare();expect(api.reserveRecoveredReviewRework).not.toHaveBeenCalled();
    await c.refresh();expect(c.getState().activationPreview).toBeNull();await c.start(true);expect(api.activateRecoveredReviewRework).not.toHaveBeenCalled();
  });
  it('locks repeated clicks and requires a read after a lost approval response',async()=>{
    const {api,controller:c,setReceipt}=fixture();await c.refresh();await c.preview();let reject;
    api.approveRecoveredReviewRework.mockImplementationOnce(()=>new Promise((_,r)=>{reject=r;}));
    const first=c.approve(approval);await c.approve(approval);expect(api.approveRecoveredReviewRework).toHaveBeenCalledTimes(1);
    setReceipt({receiptId:'r',status:'approval-only',expiresAt:future});reject(new Error('lost response'));await first;
    expect(c.getState().unknown).toBe(true);await c.approve(approval);await c.prepare();expect(api.reserveRecoveredReviewRework).not.toHaveBeenCalled();
    await c.refresh();expect(c.getState().receipt.receiptId).toBe('r');expect(c.getState().unknown).toBe(false);
  });
  it('does not continue to a start preview after the component is disposed during reservation',async()=>{
    const {api,controller:c,setReceipt,changes}=fixture();setReceipt({receiptId:'r',status:'approval-only',expiresAt:future});await c.refresh();let resolve;
    api.reserveRecoveredReviewRework.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));const pending=c.prepare();c.dispose();const count=changes.length;resolve();await pending;
    expect(api.previewRecoveredReviewReworkActivation).not.toHaveBeenCalled();expect(changes).toHaveLength(count);
  });
  it('rejects invalid bounds, expired receipts and unconfirmed actions',async()=>{
    for(const args of [[0,1,1],[1,5,1],[1,1,1441],[1.5,1,60],['',1,60]])expect(reworkBounds(...args)).toBe(false);
    expect(reworkBounds(1,4,1440)).toBe(true);
    const {api,controller:c,setReceipt}=fixture();setReceipt({receiptId:'r',status:'reserved_not_activated',expiresAt:0});await c.refresh();await c.prepare();expect(api.previewRecoveredReviewReworkActivation).not.toHaveBeenCalled();
  });
});
describe('rework UI rendering, not browser acceptance',()=>{
 const render=state=>renderToStaticMarkup(React.createElement(RecoveredReviewReworkView,{state,step:{id:'s',title:'修正成果'},agents:[]}));
 it('shows budgets, model disclosure and unchecked confirmations, without an automatic start action',()=>{
  const html=render({preview:{participants:{executor:{agentId:'e',provider:'channel',model:'model'},reviewer:{agentId:'r',provider:'channel',model:'model'}},workspaceSelection:{workspaceCanonicalPath:'synthetic'},approvalFileBaseline:{files:[{path:'result.mjs'}]},usedModelRequests:5,usedDispatches:2},unknown:false});
  expect(html).toContain('文件内容会发送给对应模型，可能计费');expect(html).toContain('确认范围（暂不启动）');expect(html).toContain('result.mjs');expect(html).not.toContain('确认开始返工');expect(html).not.toContain('checked=""');
 });
 it('does not display start controls for revoked, expired, active, blocked or finished states',()=>{
  for(const status of ['revoked','expired','active','blocked','finished']){
   const html=render({receipt:{receiptId:'r',status,expiresAt:future,executorUsed:1,reviewerUsed:0,additionalBudgets:{executorModelRequests:2,reviewerModelRequests:3,maxAdditionalDispatches:2}},activationPreview:{receiptId:'r'}});
   expect(html).not.toContain('确认开始返工');expect(html).toContain('1/2');
  }
 });
 it('keeps unknown outcomes visible and write buttons disabled while allowing status refresh',()=>{
  const html=render({unknown:true,error:'操作结果尚需核对。',detail:'synthetic-error',receipt:{status:'approval-only',expiresAt:future}});
  expect(html).toContain('role="alert"');expect(html).toContain('查看错误详情');expect(html).toMatch(/disabled=""[^>]*>准备并检查任务/);
 });
});
