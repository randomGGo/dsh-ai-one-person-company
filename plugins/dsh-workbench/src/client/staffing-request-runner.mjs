// Only deliver results while this screen/request is current. Timeout stops waiting, not Host work.
export function createStaffingRequestRunner({ waitMs = 30000 } = {}) {
  let token=0,pending=false,disposed=false,stop=null;
  return {
    async run(action,deliver) {
      if(pending||disposed)return false;
      pending=true;const current=++token;let timer;
      try {
        const result=await Promise.race([Promise.resolve().then(action),new Promise((_,reject)=>{
          stop=()=>reject(Error('staffing-wait-ended'));timer=setTimeout(stop,waitMs);
        })]);
        if(!disposed&&current===token)deliver(result);
        return !disposed&&current===token;
      } finally {clearTimeout(timer);if(current===token){pending=false;stop=null;}}
    },
    dispose(){disposed=true;token+=1;stop?.();},
  };
}
