import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {instrumentClient,requestMetrics,requestTiming} from '../src/services/performanceMetrics.js';
import {saveAttendanceRows,saveMarksRows} from '../src/services/facultyBulkSave.js';
import {pagination,pageResult} from '../src/utils/pagination.js';
test('query metrics isolate concurrent requests and count callback queries once',async()=>{
 class Client{query(sql,...args){const cb=args.at(-1);if(typeof cb==='function'){setTimeout(()=>cb(null,{rows:[]}),1);return;}return Promise.resolve({rows:[]});}}
 instrumentClient(Client);instrumentClient(Client);const client=new Client();
 const a={queries:0,dbMs:0},b={queries:0,dbMs:0};
 await Promise.all([requestMetrics.run(a,async()=>{await client.query('select 1');await new Promise((resolve,reject)=>client.query('select $1',[42],error=>error?reject(error):resolve()));}),requestMetrics.run(b,()=>client.query('select 2'))]);
 assert.equal(a.queries,2);assert.equal(b.queries,1);assert.ok(a.dbMs>=0);
});
test('slow query logs omit SQL literals and bind values',async()=>{
 class Client{async query(){await new Promise(resolve=>setTimeout(resolve,210));return {rows:[]};}}
 instrumentClient(Client);const original=console.warn,logs=[];console.warn=value=>logs.push(value);
 try{await new Client().query("select 'private-literal', $1",['private-bind']);}finally{console.warn=original;}
 assert.equal(logs.length,1);assert.match(logs[0],/slow_db_query/);assert.doesNotMatch(logs[0],/private-literal|private-bind/);
});
test('HTTP timing headers report the request query count',async t=>{
 const app=express();app.use(requestTiming);app.get('/test',(_req,res)=>{requestMetrics.getStore().queries=3;res.json({ok:true});});
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const r=await fetch(`http://127.0.0.1:${server.address().port}/test`);assert.equal(r.headers.get('x-db-query-count'),'3');assert.match(r.headers.get('server-timing'),/db;dur=/);assert.ok(r.headers.get('x-request-id'));
});
test('500 attendance rows plus logs use one query; marks use one query',async()=>{
 const calls=[],db={query:async(sql,values)=>{calls.push({sql,values});return {rows:[]};}};
 const entries=Array.from({length:500},(_,i)=>({studentId:`student-${i}`,status:'present',score:70}));
 await saveAttendanceRows(db,{entries,subjectId:'subject',classroomId:'room',date:'2026-12-15'},'faculty','actor');
 assert.equal(calls.length,1);assert.match(calls[0].sql,/with saved as/);assert.match(calls[0].sql,/attendance_logs/);assert.equal(calls[0].values[0].length,500);
 await saveMarksRows(db,{entries,subjectId:'subject',type:'internal',maximum:100},'faculty');assert.equal(calls.length,2);assert.match(calls[1].sql,/on conflict/);
});
test('pagination is bounded and hasMore needs no count query',()=>{
 assert.deepEqual(pagination({}),{limit:100,offset:0});
 assert.equal(pageResult([1,2,3],{limit:2,offset:10}).pagination.hasMore,true);
 assert.deepEqual(pageResult([1,2,3],{limit:2,offset:10}).rows,[1,2]);
 for(const query of [{limit:0},{limit:501},{offset:-1},{limit:'no'}])assert.throws(()=>pagination(query),{status:400});
});
