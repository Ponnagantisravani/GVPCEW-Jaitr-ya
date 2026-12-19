import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL='postgresql://test:test@localhost/test';process.env.JWT_SECRET='test-only-secret-at-least-32-characters';
const {pool}=await import('../src/config/db.js');
const {createApp}=await import('../src/app.js');
test('health liveness is DB-free; readiness checks only SELECT 1',async t=>{
 const original=pool.query;let calls=0,fail=false;
 pool.query=async sql=>{calls++;assert.match(sql,/^SELECT 1$/);if(fail)throw Error('offline');return {rows:[{}]};};
 const app=createApp();app.get('/__compression-test',(_req,res)=>res.json({rows:'campus '.repeat(1000)}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));pool.query=original;await pool.end();});
 const base=`http://127.0.0.1:${server.address().port}`;
 assert.equal((await fetch(base+'/health')).status,200);assert.equal(calls,0);
 assert.equal((await fetch(base+'/health?db=1')).status,200);assert.equal(calls,1);
 assert.equal((await fetch(base+'/api/health')).status,200);assert.equal(calls,2);
 fail=true;assert.equal((await fetch(base+'/health?db=1')).status,503);
 const compressed=await fetch(base+'/__compression-test',{headers:{'Accept-Encoding':'gzip'}});assert.equal(compressed.headers.get('content-encoding'),'gzip');assert.equal((await compressed.json()).rows.length,7000);
});
