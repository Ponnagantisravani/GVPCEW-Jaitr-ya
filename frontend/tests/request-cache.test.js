import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequestCache} from '../src/request-cache.js';
test('cache deduplicates, isolates keys, clones data, and invalidates after writes',async()=>{
 let calls=0,time=0;const cache=createRequestCache({now:()=>time}),loader=async()=>{calls++;return {data:{rows:[{id:1}]}};};
 const [a,b]=await Promise.all([cache.get('user-a','/subjects',loader),cache.get('user-a','/subjects',loader)]);assert.equal(calls,1);
 a.data.rows[0].id=99;assert.equal(b.data.rows[0].id,1);
 await cache.get('user-b','/subjects',loader);assert.equal(calls,2);
 time=31000;await cache.get('user-a','/subjects',loader);assert.equal(calls,3);
 cache.clear();await cache.get('user-a','/subjects',loader);assert.equal(calls,4);
 await cache.get('user-a','/subjects',loader,{cache:false});assert.equal(calls,5);
});
test('live attendance reads and failed reads are never cached',async()=>{
 let calls=0;const cache=createRequestCache(),load=async()=>{calls++;return {data:{rows:[]}};};
 await cache.get('live','/attendance-sessions/student-active',load);await cache.get('live','/attendance-sessions/student-active',load);assert.equal(calls,2);
 const fail=async()=>{calls++;throw Error('failed');};
 await assert.rejects(cache.get('failed','/subjects',fail));await assert.rejects(cache.get('failed','/subjects',fail));assert.equal(calls,4);
});
