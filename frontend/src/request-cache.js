const cacheable=/^\/(dashboard|subjects|users|notices|events|notifications|management\/(catalog|reports)|hod\/(catalog|structures|overview)|faculty\/workspace|students)$/;
export function createRequestCache({now=Date.now,max=100}={}){
 const entries=new Map();let generation=0;
 const clear=()=>{generation++;entries.clear();};
 async function get(key,path,loader,{cache=true,signal,responseType}={}){
  if(!cache||signal||(responseType&&responseType!=='json')||!cacheable.test(path))return loader();
  const found=entries.get(key);
  if(found&&found.expires>now())return found.promise.then(copy);
  const version=generation,ttl=path==='/notifications'?3000:path.startsWith('/dashboard')?10000:30000;
  const item={expires:now()+ttl};
  item.promise=Promise.resolve().then(loader).catch(error=>{if(entries.get(key)===item)entries.delete(key);throw error;});
  if(entries.size>=max)entries.delete(entries.keys().next().value);
  if(version===generation)entries.set(key,item);
  return item.promise.then(copy);
 }
 return {get,clear};
}
function copy(response){return {...response,data:structuredClone(response.data)};}
