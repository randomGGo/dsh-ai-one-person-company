// One bounded local wait for create/replay + reconciliation. Stopping never cancels Host work.
export function createAgentSaveController({ intent, waitMs = 30000, onState = () => {} }) {
  let generation=0,active=null,disposed=false;
  const publish=state=>{if(!disposed)onState(state);};
  const stop=()=>{if(active){const reject=active.reject;generation+=1;active=null;publish('unknown');reject(Error('成员保存结果尚未确认；仅停止本地等待，服务端请求未被取消。请先刷新保存结果。'));}};
  return {
    async run(adapter,{mode='create',input,origin,cardId,readWorkspace=()=>adapter.getWorkspace()}={}) {
      if(disposed||active)throw Error('成员保存正在核对，请勿重复操作。');
      const payload=mode==='create'?intent.prepare(input,origin,cardId):null;
      const sourceOrigin=intent.origin(),sourceCardId=intent.cardId(),token=++generation;let timer;
      const current=()=>!disposed&&generation===token;
      const check=()=>{if(!current())throw Error('agent-save-response-superseded');};
      const stopped=new Promise((_,reject)=>{active={reject};timer=setTimeout(stop,waitMs);});
      publish('waiting');
      const operation=(async()=>{
        let saved;
        if(mode==='create')saved=await adapter.createAgent(payload);
        else {
          if(typeof adapter.getAgentCreateReceipt!=='function')throw Error('当前连接不支持保存回执核对。');
          saved=await adapter.getAgentCreateReceipt(intent.receiptRequest());check();
          if(!saved&&mode==='retry')saved=await adapter.createAgent(intent.retry());
        }
        check();
        if(!saved?.id)throw Error('尚未查到成员保存回执；没有新增或重试请求，请稍后再刷新。');
        const workspace=await readWorkspace();check();
        if(!workspace||!Array.isArray(workspace.agents))throw Error('成员当前状态读取失败，请重新刷新保存结果。');
        const agent=workspace.agents.find(item=>item.id===saved.id&&item.status==='enabled')??null;
        return {workspace,agent,origin:sourceOrigin,cardId:sourceCardId,savedId:saved.id};
      })();
      try {
        const result=await Promise.race([operation,stopped]);check();
        if(result.agent){intent.complete();publish('resolved');}else publish('unavailable');
        return result;
      } catch(error){if(current())publish('unknown');throw error;}
      finally {clearTimeout(timer);if(generation===token)active=null;}
    },
    stop,
    dispose(){disposed=true;stop();generation+=1;},
  };
}
