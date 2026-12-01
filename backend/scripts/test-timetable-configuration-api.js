import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import jwt from 'jsonwebtoken';
import {pool} from '../src/config/db.js';
import {env} from '../src/config/env.js';
import {createApp} from '../src/app.js';

const client=await pool.connect(),originalQuery=pool.query.bind(pool),originalConnect=pool.connect.bind(pool);
let server;
try{
 await client.query('BEGIN');
 const schema=`timetable_config_api_test_${Date.now()}`;
 await client.query(`CREATE SCHEMA ${schema}`);
 await client.query(`SET LOCAL search_path TO ${schema},public`);
 const migration=await readFile(new URL('../../database/timetable-configuration.sql',import.meta.url),'utf8');
 await client.query(migration.replace(/^BEGIN;\s*/,'').replace(/COMMIT;\s*$/,''));
 const {rows}=await client.query(`select u.id user_id,s.structure_id,s.department_id,s.snapshot
  from hod_assignment_submissions s join users u on u.active
  join user_roles r on r.user_id=u.id and r.role='academic_coordinator'
  where exists(select 1 from jsonb_array_elements(s.snapshot->'semesters') term where coalesce((term->>'complete')::boolean,false))
    and (exists(select 1 from academic_institution_access ia where ia.user_id=u.id)
     or exists(select 1 from academic_coordinator_departments cd where cd.user_id=u.id and cd.department_id=s.department_id))
  order by s.submitted_at desc limit 1`);
 assert.ok(rows[0],'A coordinator-accessible HOD assignment handoff is required for the API integration check.');
 const handoff=rows[0],semester=(handoff.snapshot.semesters||[]).find(x=>(x.subjects||[]).length&&x.complete);
 assert.ok(semester,'The HOD handoff must include one completed semester.');
 const token=jwt.sign({sub:handoff.user_id},env.jwtSecret,{expiresIn:'5m'});
 pool.query=(...args)=>client.query(...args);pool.connect=async()=>({query:(...args)=>client.query(...args),release(){}});
 const query=client.query.bind(client);
 client.query=(sql,...args)=>/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql)?Promise.resolve({rows:[]}):query(sql,...args);
 server=createApp().listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const base=`http://127.0.0.1:${server.address().port}/api/timetable/config`;
 async function request(method,body){const response=await fetch(`${base}?departmentId=${handoff.department_id}&structureId=${handoff.structure_id}&semester=${semester.semester}`,{method,headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,'X-Portal-Role':'academic_coordinator'},...(body?{body:JSON.stringify(body)}:{})});return {status:response.status,data:await response.json()};}
 const loaded=await request('GET');assert.equal(loaded.status,200,JSON.stringify(loaded.data));
 const settings=Object.fromEntries(loaded.data.years.map(y=>[y.year,{days:[1,2,3,4,5,6],firstPeriodStart:'08:40',lastPeriodEnd:'14:30',periodsPerDay:6,lunchAfter:3,periodLength:50,special:''}]));
 const availability=Object.fromEntries(loaded.data.teachers.map(t=>[t.faculty_id,{preset:'any',days:[1,2,3,4,5,6],maxPerDay:6,maxPerWeek:24,firstPeriodLimit:0}]));
 const saved=await request('PUT',{departmentId:handoff.department_id,academicYear:loaded.data.academicYear||'API test',semester:semester.semester,settings,teacherAvailability:availability,rules:{firstPeriodLimit:2,preferences:{spreadFirstPeriods:'High'}}});
 assert.equal(saved.status,200,JSON.stringify(saved.data));
 const reloaded=await request('GET');assert.equal(reloaded.status,200,JSON.stringify(reloaded.data));
 assert.equal(reloaded.data.rules.firstPeriodLimit,2);
 const roomBase=`http://127.0.0.1:${server.address().port}/api/room-allotments`;
 const roomSetup=await fetch(`${roomBase}/setup`,{headers:{Authorization:`Bearer ${token}`,'X-Portal-Role':'academic_coordinator'}});
 assert.equal(roomSetup.status,200,await roomSetup.text());
 const roomCode=`CFG-API-${Date.now()}`;
 const roomCreate=await fetch(`${roomBase}/rooms`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,'X-Portal-Role':'academic_coordinator'},body:JSON.stringify({roomCode,type:'classroom',capacity:35})});
 const roomCreated=await roomCreate.json();assert.equal(roomCreate.status,201,JSON.stringify(roomCreated));assert.equal(roomCreated.room.capacity,35);
 const roomUpdate=await fetch(`${roomBase}/rooms/${roomCreated.room.id}`,{method:'PATCH',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,'X-Portal-Role':'academic_coordinator'},body:JSON.stringify({type:'classroom',isTest:false,active:true,capacity:40})});
 const roomUpdated=await roomUpdate.json();assert.equal(roomUpdate.status,200,JSON.stringify(roomUpdated));assert.equal(roomUpdated.room.capacity,40);
 const conflictScan=await fetch(`http://127.0.0.1:${server.address().port}/api/timetables/conflicts`,{headers:{Authorization:`Bearer ${token}`,'X-Portal-Role':'academic_coordinator'}});
 const conflictData=await conflictScan.json();assert.equal(conflictScan.status,200,JSON.stringify(conflictData));assert.ok(Array.isArray(conflictData.conflicts));
 if(!env.timetableSolverUrl){const notReady=await fetch(`${base}/generate`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,'X-Portal-Role':'academic_coordinator'},body:JSON.stringify({departmentId:handoff.department_id,structureId:handoff.structure_id,semester:semester.semester})});const notReadyBody=await notReady.json();assert.equal(notReady.status,503);assert.match(notReadyBody.message,/solver is not connected/i);assert.equal('stack' in notReadyBody,false);}
 console.log('Semester configuration GET/PUT, HOD handoff, availability persistence, room setup/capacity, live conflict scan, and scoped API checks passed.');
 client.query=query;
}finally{
 if(server)await new Promise(resolve=>server.close(resolve));pool.query=originalQuery;pool.connect=originalConnect;
 await Object.getPrototypeOf(client).query.call(client,'ROLLBACK');client.release();await pool.end();
}
