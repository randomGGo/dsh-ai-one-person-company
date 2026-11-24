// Canonical JSON keeps property order from changing a save intent; array order remains meaningful.
export function agentSavePayload(input) {
  const sort=value=>Array.isArray(value)?value.map(sort):value&&typeof value==='object'
    ?Object.fromEntries(Object.keys(value).sort().filter(key=>value[key]!==undefined).map(key=>[key,sort(value[key])])):value;
  return JSON.stringify(sort(input));
}
export function agentSaveSessionStorage(){try{return globalThis.sessionStorage??null;}catch{return null;}}
export function createAgentSaveIntent(newId=()=>crypto.randomUUID(), storage=null) {
  const key='dsh-workbench-agent-save-intent-v1';let pending=null;
  try{const saved=JSON.parse(storage?.getItem(key)??'null');if(saved&&/^[A-Za-z0-9_-]{16,100}$/.test(saved.requestId)&&['inline','management','assignment'].includes(saved.origin))pending={...saved,input:null};}catch{}
  const persist=()=>{try{if(pending)storage?.setItem(key,JSON.stringify({requestId:pending.requestId,origin:pending.origin,...(pending.cardId ? {cardId:pending.cardId} : {})}));else storage?.removeItem(key);}catch{}};
  return {
    prepare(input, origin, cardId = null) {
      const serialized=agentSavePayload(input);
      if(pending&&(pending.origin!==origin||(pending.cardId??null)!==cardId))throw Error('上次成员保存结果尚未确认，请先重试原保存。');
      pending={serialized,input:JSON.parse(serialized),requestId:pending?.requestId??newId(),origin,cardId};
      persist();return {...pending.input,requestId:pending.requestId};
    },
    receiptRequest(){if(!pending)throw Error('没有待确认的成员保存');return {requestId:pending.requestId};},
    hasPayload(){return Boolean(pending?.input);},
    retry(){if(!pending?.input)throw Error('尚未查到保存回执，原草稿未在此页面保留。请从原创建入口重新填写后保存；会沿用原请求，避免重复。');return {...pending.input,requestId:pending.requestId};},
    pending(){return pending!==null;},
    origin(){return pending?.origin;},
    cardId(){return pending?.cardId ?? null;},
    complete(){pending=null;persist();},
  };
}
