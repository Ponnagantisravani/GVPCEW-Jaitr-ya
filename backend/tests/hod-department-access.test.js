import test from 'node:test';
import assert from 'node:assert/strict';
import {academicAccess} from '../src/services/academicAccess.js';

test('HOD without explicit department mapping gets the department on their faculty profile',async()=>{
 const departmentId='cccccccc-cccc-cccc-cccc-cccccccccccc';let statement='';let values;
 const db={query:async(sql,params)=>{statement=sql;values=params;return {rows:[{department_ids:[departmentId]}]};}};
 const access=await academicAccess({user:{activeRole:'hod',sub:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'}},db);
 assert.equal(access.institutionWide,false);
 assert.deepEqual(access.departmentIds,[departmentId]);
 assert.match(statement,/from faculty f/);
 assert.match(statement,/not exists\(select 1 from hod_departments where user_id=\$1\)/);
 assert.equal(values[0],'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
});
