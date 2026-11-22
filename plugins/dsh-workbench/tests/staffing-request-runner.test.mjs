import { describe,it,expect,vi } from 'vitest';
import { createStaffingRequestRunner } from '../src/client/staffing-request-runner.mjs';
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
describe('staffing draft response isolation',()=>{
 it('suppresses double submission and late results after timeout, then permits refresh',async()=>{
  vi.useFakeTimers();try{
   const runner=createStaffingRequestRunner({waitMs:50}),first=deferred(),deliver=vi.fn();
   const pending=runner.run(()=>first.promise,deliver);const rejected=expect(pending).rejects.toThrow('wait-ended');
   expect(await runner.run(()=>{throw Error('duplicate');},deliver)).toBe(false);
   await vi.advanceTimersByTimeAsync(51);await rejected;
   expect(await runner.run(async()=> 'fresh',deliver)).toBe(true);
   first.resolve('old');await Promise.resolve();expect(deliver.mock.calls).toEqual([['fresh']]);
  }finally{vi.useRealTimers();}
 });
 it('never opens a draft after leaving the screen',async()=>{
  const runner=createStaffingRequestRunner(),first=deferred(),deliver=vi.fn();
  const pending=runner.run(()=>first.promise,deliver);const rejected=expect(pending).rejects.toThrow('wait-ended');
  runner.dispose();await rejected;first.resolve('old');await Promise.resolve();expect(deliver).not.toHaveBeenCalled();
  expect(await runner.run(async()=> 'new',deliver)).toBe(false);
 });
});
