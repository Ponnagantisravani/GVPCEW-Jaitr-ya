import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL='postgresql://test:test@127.0.0.1:5432/test';
process.env.JWT_SECRET='test-only-secret-with-at-least-32-characters';
const {pool}=await import('../src/config/db.js');
const {syllabusTransaction,saveSyllabusStructure}=await import('../src/services/syllabusStructureStorage.js');
const {deleteSyllabusStructure}=await import('../src/routes/hod.js');
const departmentId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',id='cccccccc-cccc-4ccc-8ccc-cccccccccccc';

test('syllabus transaction cleanup and guarded deletion',async t=>{
 const connect=pool.connect;
 t.after(async()=>{pool.connect=connect;await pool.end();});
 await t.test('invalid parsed loads fail before acquiring a transaction',async()=>{
  pool.connect=async()=>assert.fail('invalid course data must be rejected before checkout');
  await assert.rejects(saveSyllabusStructure({matched:[{code:'24BM11RC01',credits:111105160,periodsPerWeek:3}]}),error=>error.status===422&&error.message.includes('24BM11RC01'));
 });
 await t.test('a dropped transaction connection rolls back, discards and reports 503',async()=>{
  const calls=[];let discarded=false;
  pool.connect=async()=>({query:async sql=>{calls.push(sql);return {rows:[]};},release(error){discarded=Boolean(error);}});
  await assert.rejects(syllabusTransaction(async()=>{throw new Error('Connection terminated unexpectedly');}),error=>error.status===503&&error.message.includes('Refresh saved structures'));
  assert.equal(calls.at(-1),'rollback');assert.ok(discarded);assert.ok(!calls.includes('commit'));
 });
 await t.test('72 subjects and 73 PDFs are written in two bulk queries',async()=>{
  const calls=[];let released=false;
  pool.connect=async()=>({query:async(sql,values=[])=>{
   calls.push({sql,values});
   if(sql.startsWith('insert into semester_subjects'))return {rows:Array.from({length:72},(_,i)=>({semester:Math.floor(i/9)+1,subject_code:`CODE${i}`}))};
   if(sql.startsWith('update syllabus_structures'))return {rows:[{id,program:'B.Tech CSM'}]};
   return {rows:[]};
  },release(error){assert.equal(error,undefined);released=true;}});
  const matched=Array.from({length:72},(_,i)=>({year:Math.ceil((i+1)/18),semester:Math.floor(i/9)+1,code:`CODE${i}`,title:`Subject ${i}`,type:'theory',credits:3,periodsPerWeek:3,pdf:Buffer.from('%PDF-test'),item:{startPage:i+1,endPage:i+1}}));
  const saved=await saveSyllabusStructure({program:'B.Tech CSM',batch:'2024-2028',regulation:'Autonomous',departmentId,department:'CSE',fileName:'csm.pdf',bytes:Buffer.from('%PDF-test'),userId:id,matched});
  assert.ok(!('version' in saved.structure));assert.equal(saved.subjects.length,72);assert.ok(released);
  assert.equal(calls.filter(x=>x.sql.startsWith('insert into semester_subjects')).length,1);
  const pdfs=calls.filter(x=>x.sql.startsWith('insert into syllabi'));assert.equal(pdfs.length,1);assert.equal(pdfs[0].values.length,730);assert.doesNotMatch(pdfs[0].sql,/returning \*/);
  assert.ok(calls.find(x=>x.sql.includes('pg_advisory_xact_lock')));
  assert.match(calls.find(x=>x.sql.startsWith('insert into syllabus_structures')).sql,/values\(/);
  assert.equal(calls.at(-1).sql,'commit');
 });
 for(const [label,failure,rollbackFails,discarded] of [
  ['validation failure',Object.assign(new Error('invalid'),{status:409}),false,false],
  ['read timeout',new Error('Query read timeout'),false,true],
  ['server statement timeout',Object.assign(new Error('cancelled'),{code:'57014'}),false,false],
  ['rollback failure',new Error('write failed'),true,true]
 ])await t.test(label+' rolls back and releases the client',async()=>{
  const calls=[];let released=false;
  pool.connect=async()=>({query:async sql=>{calls.push(sql);if(sql==='rollback'&&rollbackFails)throw new Error('connection lost');return {rows:[]};},release(error){released=true;assert.equal(Boolean(error),discarded);}});
  await assert.rejects(syllabusTransaction(async()=>{throw failure;}),error=>failure.message==='Query read timeout'||failure.code==='57014'?error.status===503:error===failure);
  assert.equal(calls.at(-1),'rollback');assert.ok(!calls.includes('commit'));assert.ok(released);
 });
 for(const reason of ['preference_sheets','coordinator_submissions','assignments','assignment_history','timetables'])await t.test('deletion blocks '+reason,async()=>{
  const calls=[];
  pool.connect=async()=>({query:async sql=>{
   calls.push(sql);
   if(sql.startsWith('select * from syllabus_structures'))return {rows:[{id,department_id:departmentId}]};
   if(sql.includes('select array('))return {rows:[{department_ids:[departmentId]}]};
   if(sql.includes('exists(select 1 from preference_sheets'))return {rows:[{[reason]:true}]};
   return {rows:[]};
  },release(){}});
  await assert.rejects(deleteSyllabusStructure({params:{id},user:{sub:id,activeRole:'hod'}},{json(){assert.fail('must not succeed');}}),error=>error.status===409&&error.message.includes(reason.replaceAll('_',' ')));
  assert.equal(calls.at(-1),'rollback');assert.ok(!calls.some(sql=>sql.startsWith('delete from')));
 });
 await t.test('deletion enforces department scope',async()=>{
  const calls=[];
  pool.connect=async()=>({query:async sql=>{calls.push(sql);return {rows:sql.startsWith('select *')?[{id,department_id:departmentId}]:[]};},release(){}});
  await assert.rejects(deleteSyllabusStructure({params:{id},user:{sub:id,activeRole:'hod'}},{json(){}}),{status:403});
  assert.equal(calls.at(-1),'rollback');
 });
 await t.test('unused structure deletes atomically',async()=>{
  const calls=[];let result,released=false;
  pool.connect=async()=>({query:async sql=>{
   calls.push(sql);
   if(sql.startsWith('select * from syllabus_structures'))return {rows:[{id,department_id:departmentId,status:'draft'}]};
   if(sql.includes('select array('))return {rows:[{department_ids:[departmentId]}]};
   if(sql.includes('exists(select 1 from preference_sheets'))return {rows:[{}]};
   if(sql.startsWith('select document_id'))return {rows:[{id}]};
   return {rows:[]};
  },release(){released=true;}});
  await deleteSyllabusStructure({params:{id},user:{sub:id,activeRole:'hod'}},{json(value){result=value;}});
  assert.match(result.message,/deleted/);assert.equal(calls.at(-1),'commit');assert.ok(released);
  assert.ok(calls.some(sql=>sql.startsWith('delete from syllabus_structures')));
 });
});
