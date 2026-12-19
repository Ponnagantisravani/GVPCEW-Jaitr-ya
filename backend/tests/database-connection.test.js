import test from 'node:test';
import assert from 'node:assert/strict';
import {databasePoolOptions,retryConnectionOnce,guardClientErrors} from '../src/config/databaseConnection.js';
import {EventEmitter} from 'node:events';
test('Neon requires pooled TLS URI and keeps the explicit pg SSL settings',()=>{
 const uri='postgresql://user:secret@ep-example-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require';
 const options=databasePoolOptions(uri);
 assert.equal(options.connectionTimeoutMillis,15000);assert.equal(options.query_timeout,30000);assert.equal(options.max,10);
 assert.deepEqual(options.ssl,{rejectUnauthorized:false});assert.equal(new URL(options.connectionString).searchParams.has('sslmode'),false);
 assert.throws(()=>databasePoolOptions(uri.replace('-pooler','')),/pooled/);
 assert.throws(()=>databasePoolOptions(uri.replace('?sslmode=require','')),/sslmode=require/);
 assert.equal(databasePoolOptions('postgresql://test:test@localhost/test').ssl,false);
});
test('checked-out client disconnects are handled without replaying or releasing work',()=>{
 const client=new EventEmitter(),errors=[];
 guardClientErrors(client,error=>errors.push(error.message));guardClientErrors(client,()=>assert.fail('duplicate guard'));
 assert.doesNotThrow(()=>client.emit('error',new Error('Connection terminated unexpectedly')));
 assert.doesNotThrow(()=>client.emit('error',new Error('Connection closed')));
 assert.equal(client.listenerCount('error'),1);assert.equal(errors.length,2);
});
test('connection acquisition retries once and does not replay SQL/auth failures',async()=>{
 let count=0;
 assert.equal(await retryConnectionOnce(async()=>{if(++count===1)throw Object.assign(new Error('reset'),{code:'ECONNRESET'});return 'connected';},async()=>{}),'connected');assert.equal(count,2);
 count=0;await assert.rejects(retryConnectionOnce(async()=>{count++;throw Object.assign(new Error('unreachable'),{code:'ECONNREFUSED'});},async()=>{}));assert.equal(count,2);
 for(const code of ['28P01','23505','57014']){count=0;await assert.rejects(retryConnectionOnce(async()=>{count++;throw Object.assign(new Error('sql failure'),{code});},async()=>{}));assert.equal(count,1);}
});
