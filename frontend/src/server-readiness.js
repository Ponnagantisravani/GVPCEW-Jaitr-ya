export function isServerConnectionError(error){
 return ['ERR_NETWORK','ECONNABORTED','ETIMEDOUT','ECONNRESET','ECONNREFUSED'].includes(error?.code)
  ||[502,503,504].includes(error?.response?.status);
}
export function createServerReadiness({probe,onWaiting=()=>{},wait=()=>new Promise(resolve=>setTimeout(resolve,500)),now=Date.now,ttl=300000}){
 const ready=new Map(),pending=new Map();
 return async function ensure(base){
  if(ready.has(base)&&now()-ready.get(base)<ttl)return;
  if(pending.has(base))return pending.get(base);
  const task=(async()=>{
   const timer=setTimeout(()=>onWaiting(true),4000);
   try{
    try{await probe(base);}catch(error){if(!isServerConnectionError(error))throw error;onWaiting(true);await wait();await probe(base);}
    ready.set(base,now());
   }finally{clearTimeout(timer);onWaiting(false);}
  })();
  pending.set(base,task);
  try{return await task;}finally{pending.delete(base);}
 };
}
