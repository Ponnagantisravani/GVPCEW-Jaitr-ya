import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
test('API health gates writes, retries a read once, and never replays an upload',async()=>{
 const original=axios.defaults.adapter,previousWindow=globalThis.window;
 globalThis.window={location:{pathname:'/hod.html'}};
 let reads=0,writes=0,probes=0,coldProbes=0;
 axios.defaults.adapter=async config=>{
  if(config.url.endsWith('/health')){
   if(config.url.includes('not-connected.invalid')){coldProbes++;throw new axios.AxiosError('Still asleep','ERR_NETWORK',config);}
   probes++;return {status:200,config,data:{service:'gvpcew-attendance-backend',database:'ok'}};
  }
  if(config.method==='get'){
   if(++reads===1)throw new axios.AxiosError('Connection reset','ERR_NETWORK',config);
   return {status:200,config,data:{structures:[]}};
  }
  writes++;throw new axios.AxiosError('Response lost after upload','ERR_NETWORK',config);
 };
 try{
  const {api}=await import('../src/api.js');
  assert.deepEqual((await api.get('/hod/structures')).data.structures,[]);
  assert.equal(reads,2);assert.equal(probes,1);
  await api.get('/hod/structures');assert.equal(reads,2,'unchanged list should be cached');
  await assert.rejects(api.post('/hod/structures/upload',{pdf:'test'}));assert.equal(writes,1);
  await api.get('/hod/structures');assert.equal(reads,3,'ambiguous write invalidates the list cache');
  await assert.rejects(api.get('/hod/structures',{baseURL:'https://not-connected.invalid/api'}));
  assert.equal(coldProbes,2);assert.equal(reads,3,'failed readiness must not send the actual request');
 }finally{axios.defaults.adapter=original;globalThis.window=previousWindow;}
});
