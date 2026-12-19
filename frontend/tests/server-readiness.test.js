import test from 'node:test';
import assert from 'node:assert/strict';
import {createServerReadiness} from '../src/server-readiness.js';
test('concurrent requests share a health probe and cache readiness',async()=>{
 let probes=0,release;const gate=new Promise(resolve=>{release=resolve;});
 const ensure=createServerReadiness({probe:async()=>{probes++;await gate;}});
 const a=ensure('/api'),b=ensure('/api');release();await Promise.all([a,b]);await ensure('/api');assert.equal(probes,1);
});
test('cold connection failure retries once, then clears waiting state',async()=>{
 let probes=0;const waiting=[];
 const ensure=createServerReadiness({probe:async()=>{probes++;throw {code:'ERR_NETWORK'};},wait:async()=>{},onWaiting:value=>waiting.push(value)});
 await assert.rejects(ensure('/api'));assert.equal(probes,2);assert.deepEqual(waiting,[true,false]);
});
test('application errors are not cold-start retries; readiness expires',async()=>{
 let probes=0,time=0;
 const ensure=createServerReadiness({probe:async()=>{probes++;},now:()=>time,ttl:10});
 await ensure('/api');time=20;await ensure('/api');assert.equal(probes,2);
 probes=0;const invalid=createServerReadiness({probe:async()=>{probes++;throw new Error('Wrong backend');}});
 await assert.rejects(invalid('/api'));assert.equal(probes,1);
});
