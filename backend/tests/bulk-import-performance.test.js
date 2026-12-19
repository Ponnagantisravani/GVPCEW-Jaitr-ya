import test from 'node:test';
import assert from 'node:assert/strict';
import {importStudentRows} from '../src/services/studentBulkImport.js';
import {confirmSyllabus} from '../src/services/confirmSyllabus.js';
import {importRooms} from '../src/services/roomBulkSave.js';
import {managementCatalog} from '../src/services/managementCatalog.js';
test('student imports use a constant three queries when sections exist',async()=>{
 const calls=[],db={query:async(sql,values)=>{calls.push({sql,values});
  if(sql.startsWith('select distinct'))return {rows:[{year_number:1,semester_number:1}]};
  if(sql.startsWith('select id,year_number'))return {rows:[{id:'section',year_number:1,semester_number:1,section_name:'1'}]};
  return {rows:[{added:500,updated:0}]};
 }};
 const rows=Array.from({length:500},(_,i)=>({year:1,section_number:'1',section:'1CSE1',name:`Student ${i}`,roll_number:`ROLL${i}`}));
 assert.deepEqual(await importStudentRows(db,rows,{id:'dept'},'2026-2027'),{added:500,updated:0});
 assert.equal(calls.length,3);assert.match(calls[2].sql,/synced as/);assert.equal(JSON.parse(calls[2].values[1]).length,500);
});
test('management catalog uses one scoped SQL query and omits student rows by default',async()=>{
 const calls=[],db={query:async(sql,values)=>{calls.push({sql,values});return {rows:[{students:[],sections:[]}]};}};
 await managementCatalog(db,{institutionWide:false,departmentIds:['dept']});
 assert.equal(calls.length,1);assert.deepEqual(calls[0].values,[false,['dept']]);assert.doesNotMatch(calls[0].sql,/limit \$3/);
 await managementCatalog(db,{institutionWide:true,departmentIds:[]},{includeStudents:true,page:{limit:100,offset:200}});
 assert.equal(calls.length,2);assert.deepEqual(calls[1].values,[true,[],101,200]);assert.match(calls[1].sql,/limit \$3 offset \$4/);
});
test('room imports and their closed slots use three queries for the whole file',async()=>{
 const calls=[],rows=Array.from({length:100},(_,i)=>({code:'R'+i,name:'Room '+i,type:'classroom',capacity:40,department_id:null,slots:[{day:1,start:1,end:2,note:''}]}));
 const db={query:async(sql,values)=>{calls.push({sql,values});return {rows:sql.startsWith('insert into classrooms')?rows.map((r,i)=>({id:'room'+i,room_code:r.code})):[]};}};
 await importRooms(db,rows);assert.equal(calls.length,3);assert.equal(JSON.parse(calls[2].values[0]).length,100);
});
test('syllabus confirmation uses six bulk queries with an existing catalog',async()=>{
 const calls=[],rows=Array.from({length:72},(_,i)=>({id:`ss${i}`,subject_code:`CODE${i}`,subject_name:`Subject ${i}`,year:1,semester:1}));
 const db={query:async(sql,values)=>{calls.push({sql,values});return {rows:sql.startsWith('select id,code')?rows.map((s,i)=>({id:`catalog${i}`,code:s.subject_code,department_id:'dept'})):[]};}};
 await confirmSyllabus(db,{id:'structure',department_id:'dept'},rows,'actor');
 assert.equal(calls.length,6);assert.match(calls[3].sql,/insert into section_subjects/);assert.match(calls.at(-1).sql,/confirmed/);
});
test('syllabus confirmation blocks cross-department course code reuse',async()=>{
 const db={query:async()=>({rows:[{id:'catalog',code:'CODE',department_id:'other'}]})};
 await assert.rejects(confirmSyllabus(db,{id:'structure',department_id:'dept'},[{subject_code:'CODE'}],'actor'),{status:409});
});
