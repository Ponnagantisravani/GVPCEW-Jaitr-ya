import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import jwt from 'jsonwebtoken';
import {pool} from '../src/config/db.js';
import {env} from '../src/config/env.js';
import {createApp} from '../src/app.js';
import {solverRequestState} from '../src/routes/timetableGenerator.js';

// All application writes, including Publish's compatibility rows and
// notifications, share one transaction and are rolled back in finally.
const client=await pool.connect(),originalQuery=pool.query.bind(pool),originalConnect=pool.connect.bind(pool),originalSolverUrl=env.timetableSolverUrl,originalSolverRequest=solverRequestState.request;
let server;
try{
  await client.query('BEGIN');
  const schema=`timetable_generation_e2e_${Date.now()}`;
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`SET LOCAL search_path TO ${schema},public`);
  for(const path of ['../../database/timetable-configuration.sql','../../database/timetable-schedule-versions.sql']){
    const sql=await readFile(new URL(path,import.meta.url),'utf8');
    await client.query(sql.replace(/^\s*BEGIN;\s*/i,'').replace(/\s*COMMIT;\s*$/i,''));
  }
  const projectedFks=await client.query(`select c.conname,t.relname table_name from pg_constraint c join pg_class t on t.oid=c.conrelid
    where c.contype='f' and c.confrelid='public.timetable_schedule_versions'::regclass and c.conrelid in ('public.timetable'::regclass,'public.room_allotments'::regclass)`);
  for(const fk of projectedFks.rows)await client.query(`alter table public.${fk.table_name} drop constraint "${fk.conname}"`);
  const handoffs=(await client.query(`select u.id user_id,s.id submission_id,s.structure_id,s.department_id,s.version,s.snapshot
    from hod_assignment_submissions s join users u on u.active
    join user_roles r on r.user_id=u.id and r.role='academic_coordinator'
    where exists(select 1 from academic_institution_access ia where ia.user_id=u.id)
       or exists(select 1 from academic_coordinator_departments cd where cd.user_id=u.id and cd.department_id=s.department_id)
    order by s.submitted_at desc limit 10`)).rows;
  const baseHandoff=handoffs[0];
  assert.ok(baseHandoff,'A coordinator-accessible HOD submission is required for the seeded selection test.');
  const departmentId=baseHandoff.department_id,structureId=baseHandoff.structure_id;
  const facultyRows=(await client.query('select f.id,u.full_name from faculty f join users u on u.id=f.user_id where f.department_id=$1 and u.active order by f.id limit 8',[departmentId])).rows;
  assert.ok(facultyRows.length>=4,'Four active faculty are required for the seeded selection test.');
  const syntheticTerms=[];
  for(let semesterNumber=1;semesterNumber<=8;semesterNumber++){
    const year=Math.ceil(semesterNumber/2);
    const subject=(await client.query(`select id,subject_code,subject_name,type,credits,periods_per_week,elective_block_key from semester_subjects where structure_id=$1 and year=$2 and semester=$3 and type='theory' and periods_per_week between 1 and 4 order by subject_code limit 1`,[structureId,year,semesterNumber])).rows[0];
    const section=(await client.query('select id,section_name,academic_year from academic_sections where department_id=$1 and year_number=$2 and semester_number=$3 order by section_name limit 1',[departmentId,year,semesterNumber])).rows[0];
    const subjects=subject&&section?[{id:subject.id,code:subject.subject_code,name:subject.subject_name,type:subject.type,electiveBlockKey:subject.elective_block_key,credits:Number(subject.credits),periodsPerWeek:Number(subject.periods_per_week),sectionsCount:1,sections:[{sectionId:section.id,sectionName:section.section_name,academicYear:section.academic_year,facultyId:facultyRows[year-1].id,facultyName:facultyRows[year-1].full_name,confirmed:true}],assigned:1,confirmed:1,required:1}]:[];
    syntheticTerms.push({year,semester:semesterNumber,subjects,assigned:subjects.length,confirmed:subjects.length,required:subjects.length,complete:Boolean(subjects.length)});
  }
  for(const year of [1,2,3,4])assert.ok(syntheticTerms.find(t=>t.year===year&&t.semester===(year-1)*2+1)?.complete,`Seed data requires one section and a theory subject for Year ${year}'s first semester.`);
  const baseSnapshot={...baseHandoff.snapshot,semesters:syntheticTerms,years:[1,2,3,4].map(year=>({year,semesters:syntheticTerms.filter(t=>t.year===year)}))};
  const nextVersion=Number((await client.query('select coalesce(max(version),0)+1 version from hod_assignment_submissions where structure_id=$1',[structureId])).rows[0].version);
  const older=(await client.query('insert into hod_assignment_submissions(structure_id,department_id,version,snapshot,note,submitted_by) values($1,$2,$3,$4::jsonb,$5,$6) returning id,version,snapshot',[structureId,departmentId,nextVersion,JSON.stringify(baseSnapshot),'generator selection seed',baseHandoff.user_id])).rows[0];
  const handoff={...baseHandoff,submission_id:older.id,version:older.version,snapshot:older.snapshot};
  const semester=1,terms=syntheticTerms.filter(t=>t.semester%2===1);
  const coordinatorToken=jwt.sign({sub:handoff.user_id},env.jwtSecret,{expiresIn:'10m'});
  const rawQuery=client.query.bind(client);
  client.query=(sql,...args)=>/^(BEGIN|COMMIT|ROLLBACK)$/i.test(String(sql).trim())?Promise.resolve({rows:[]}):rawQuery(sql,...args);
  pool.query=(...args)=>client.query(...args);
  pool.connect=async()=>({query:(...args)=>client.query(...args),release(){}});
  env.timetableSolverUrl='http://127.0.0.1:8000';
  server=createApp().listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const base=`http://127.0.0.1:${server.address().port}/api`;
  async function request(path,{method='GET',body,token=coordinatorToken,role='academic_coordinator'}={}){
    const response=await fetch(`${base}${path}`,{method,headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,'X-Portal-Role':role},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const data=await response.json();return {status:response.status,data};
  }
  const configPath=`/timetable/config?departmentId=${departmentId}&submissionId=${handoff.submission_id}&semester=${semester}`;
  const loaded=await request(configPath);assert.equal(loaded.status,200,JSON.stringify(loaded.data));
  assert.ok(loaded.data.academicYear,'The selected handoff needs an academic year.');
  assert.equal(loaded.data.handoff.id,handoff.submission_id);
  assert.deepEqual(loaded.data.yearSummaries.map(y=>y.semester),[1,2,3,4].map(y=>(y-1)*2+semester));
  const otherSemester=semester===1?2:1;
  const switched=await request(`/timetable/config?departmentId=${departmentId}&submissionId=${handoff.submission_id}&semester=${otherSemester}`);
  assert.equal(switched.status,200);assert.equal(switched.data.semester,otherSemester);
  assert.deepEqual(switched.data.yearSummaries.map(y=>y.semester),[1,2,3,4].map(y=>(y-1)*2+otherSemester));
  assert.ok(JSON.stringify(switched.data.subjects)!==JSON.stringify(loaded.data.subjects),'Switching semester must change the selected HOD term data.');
  console.log('PASS semester switch updates all four year terms for the selected HOD handoff');
  const changedSnapshot=structuredClone(handoff.snapshot);
  const oldCode=loaded.data.subjects[0].code;
  const selectedTerm=changedSnapshot.semesters.find(x=>Number(x.year)===1&&Number(x.semester)===semester);
  selectedTerm.subjects[0].code='NEW-HANDOFF-ONLY';
  const newer=await client.query('insert into hod_assignment_submissions(structure_id,department_id,version,snapshot,note,submitted_by) values($1,$2,$3,$4::jsonb,$5,$6) returning id',[structureId,departmentId,handoff.version+1,JSON.stringify(changedSnapshot),'selection isolation test',handoff.user_id]);
  const handoffChoices=await request('/hod/coordinator-submissions');
  assert.equal(handoffChoices.status,200);assert.ok(handoffChoices.data.submissions.some(x=>x.id===handoff.submission_id));assert.ok(handoffChoices.data.submissions.some(x=>x.id===newer.rows[0].id));
  const afterNewSubmission=await request(configPath);
  assert.equal(afterNewSubmission.status,200);assert.equal(afterNewSubmission.data.handoff.id,handoff.submission_id);assert.equal(afterNewSubmission.data.subjects[0].code,oldCode);
  const switchedHandoff=await request(`/timetable/config?departmentId=${departmentId}&submissionId=${newer.rows[0].id}&semester=${semester}`);
  assert.equal(switchedHandoff.status,200);assert.equal(switchedHandoff.data.handoff.id,newer.rows[0].id);assert.equal(switchedHandoff.data.subjects[0].code,'NEW-HANDOFF-ONLY');
  console.log('PASS a new HOD submission does not replace the explicitly selected older handoff');
  const semesterSubjects=terms.flatMap(t=>t.subjects||[]);
  const settings=Object.fromEntries(loaded.data.years.map(y=>[y.year,{days:Number(y.year)===4?[1,2,3,4,5]:[1,2,3,4,5,6],firstPeriodStart:'08:40',lastPeriodEnd:'15:20',periodsPerDay:Number(y.year)===3?7:6,lunchAfter:3,periodLength:50,special:''}]));
  const availability=Object.fromEntries(loaded.data.teachers.map(t=>[t.faculty_id,{preset:'any',days:[1,2,3,4,5,6],maxPerDay:12,maxPerWeek:60,firstPeriodLimit:20}]));
  const saved=await request('/timetable/config',{method:'PUT',body:{departmentId,academicYear:loaded.data.academicYear,yearAcademicYears:Object.fromEntries(loaded.data.yearSummaries.map(y=>[y.year,y.academicYear])),semester,yearSemesters:Object.fromEntries(loaded.data.yearSummaries.map(y=>[y.year,y.semester])),settings,teacherAvailability:availability,rules:{firstPeriodLimit:20,preferences:{spreadFirstPeriods:'Low',noRepeat:'Low',avoidGaps:'Low',maxConsecutive:'Low',stability:'Low'}}}});
  assert.equal(saved.status,200,JSON.stringify(saved.data));

  let electiveSubjects=[],electiveSectionId=null;
  for(const year of loaded.data.yearSummaries){
    const options=year.subjects.filter(s=>s.type==='elective'&&s.id&&s.sections?.some(x=>x.confirmed&&x.facultyId));
    for(const groupKey of new Set(options.map(s=>s.electiveBlockKey||`year-${year.year}-semester-${year.semester}`))){
      const group=options.filter(s=>(s.electiveBlockKey||`year-${year.year}-semester-${year.semester}`)===groupKey);
      if(group.length<2)continue;
      const sets=group.map(subject=>new Set(subject.sections.filter(x=>x.confirmed&&x.facultyId).map(x=>x.sectionId)));
      const shared=[...sets[0]].find(id=>sets.every(set=>set.has(id)));
      if(shared){electiveSubjects=group;electiveSectionId=shared;break;}
    }
    if(electiveSubjects.length)break;
  }
  let students=[];
  if(electiveSubjects.length>=2){
    const sectionId=electiveSectionId;
    if(sectionId){
      const blockKey=`e2e-${Date.now()}`;
      for(const subject of electiveSubjects)await client.query('update semester_subjects set elective_block_key=$2 where id=$1',[subject.id,blockKey]);
      for(let i=0;i<2;i++){
        const user=(await client.query(`insert into users(full_name,email,password_hash,role) values($1,$2,'test-only','student') returning id`,[`Timetable E2E ${i+1}`,`timetable-e2e-${Date.now()}-${i}@example.invalid`])).rows[0];
        await client.query("insert into user_roles(user_id,role) values($1,'student')",[user.id]);
        const student=(await client.query(`insert into students(user_id,department_id,roll_number,section,academic_section_id) values($1,$2,$3,'E2E',$4) returning id`,[user.id,departmentId,`E2E-${Date.now()}-${i}`,sectionId])).rows[0];
        students.push({userId:user.id,studentId:student.id,subject:electiveSubjects[i]});
        const studentToken=jwt.sign({sub:user.id},env.jwtSecret,{expiresIn:'10m'});
        const choice=await request(`/students/elective-choices/${blockKey}`,{method:'PUT',body:{semesterSubjectId:electiveSubjects[i].id},token:studentToken,role:'student'});
        assert.equal(choice.status,200,JSON.stringify(choice.data));
        const options=await request('/students/elective-choices',{token:studentToken,role:'student'});
        assert.equal(options.status,200,JSON.stringify(options.data));
        assert.ok(options.data.blocks.some(block=>block.blockKey===blockKey&&block.selected===electiveSubjects[i].id));
      }
    }
  }

  const generated=await request('/timetable/config/generate',{method:'POST',body:{departmentId,submissionId:handoff.submission_id,semester}});
  assert.equal(generated.status,200,JSON.stringify(generated.data));
  assert.equal(generated.data.status,'feasible');
  assert.ok(generated.data.scheduleVersionId);
  const savedRun=(await client.query('select inputs_snapshot from generation_runs where id=$1',[generated.data.runId])).rows[0];
  assert.equal(savedRun.inputs_snapshot.selection.submissionId,handoff.submission_id);
  assert.equal(savedRun.inputs_snapshot.selection.semester,semester);
  assert.deepEqual([...new Set(savedRun.inputs_snapshot.classes.map(x=>x.year))].sort(),[1,2,3,4]);
  assert.ok(savedRun.inputs_snapshot.tasks.every(task=>semesterSubjects.some(subject=>subject.id===task.subjectId)),
    'The solver input must contain assignments only from the selected handoff and mapped semester.');
  console.log('PASS stored solver input records the exact selected handoff, semester, and subject assignments');
  console.log(`PASS real solver connected through coordinator generate endpoint (${generated.data.solveTimeMs} ms)`);
  const listing=await request(`/timetable/config/versions?departmentId=${departmentId}&academicYear=${encodeURIComponent(loaded.data.academicYear)}&semester=${semester}`);
  assert.equal(listing.status,200);assert.ok(listing.data.versions.some(v=>v.id===generated.data.scheduleVersionId&&v.status==='draft'));
  const detail=await request(`/timetable/config/versions/${generated.data.scheduleVersionId}`);
  assert.equal(detail.status,200);assert.ok(detail.data.events.length>0);assert.ok(detail.data.events.every(event=>Array.isArray(event.sections)&&Array.isArray(event.staff)));
  console.log('PASS solver result saved as a reviewable draft with event details');

  const editable=detail.data.events.find(e=>e.event_type!=='elective_block');
  assert.ok(editable,'Draft should include at least one class event.');
  const locked=await request(`/timetable/config/versions/${generated.data.scheduleVersionId}/events/${editable.id}`,{method:'PATCH',body:{day:Number(editable.day_of_week),period:Number(editable.period_start),locked:true}});
  assert.equal(locked.status,200,JSON.stringify(locked.data));
  const regenerated=await request('/timetable/config/generate',{method:'POST',body:{departmentId,submissionId:handoff.submission_id,semester,previousVersionId:generated.data.scheduleVersionId}});
  assert.equal(regenerated.status,200,JSON.stringify(regenerated.data));assert.equal(regenerated.data.status,'feasible');
  const regeneratedDetail=await request(`/timetable/config/versions/${regenerated.data.scheduleVersionId}`);
  assert.equal(regeneratedDetail.status,200);assert.ok(regeneratedDetail.data.events.some(e=>e.locked));
  console.log('PASS review edit, cell lock, and regeneration around saved lock');

  const published=await request(`/timetable/config/versions/${regenerated.data.scheduleVersionId}/publish`,{method:'POST',body:{}});
  assert.equal(published.status,200,JSON.stringify(published.data));assert.ok(published.data.compatibilityRows>0);
  const finalDetail=await request(`/timetable/config/versions/${regenerated.data.scheduleVersionId}`);
  assert.equal(finalDetail.data.version.status,'published');
  console.log(`PASS publish wrote ${published.data.compatibilityRows} legacy timetable rows and marked version published`);
  const classView=await request('/timetables/coordinator');
  assert.equal(classView.status,200,JSON.stringify(classView.data));
  const expectedSection=finalDetail.data.events.find(event=>event.sections?.length)?.sections[0].id;
  assert.ok(classView.data.timetable.some(row=>row.section_id===expectedSection&&row.academic_year===loaded.data.academicYear));
  console.log('PASS coordinator class timetable reads the published versioned events');
  const staff=finalDetail.data.events.flatMap(event=>event.staff||[])[0];
  if(staff){
    const faculty=(await client.query('select user_id from faculty where id=$1',[staff.id])).rows[0];
    if(faculty){await client.query("insert into user_roles(user_id,role) values($1,'faculty') on conflict do nothing",[faculty.user_id]);
      const facultyToken=jwt.sign({sub:faculty.user_id},env.jwtSecret,{expiresIn:'10m'});
      const facultyView=await request('/timetables/faculty',{token:facultyToken,role:'faculty'});
      assert.equal(facultyView.status,200,JSON.stringify(facultyView.data));assert.ok(facultyView.data.timetable.length);
      const studentView=await request('/timetables/faculty/student-view',{token:facultyToken,role:'faculty'});
      assert.equal(studentView.status,200,JSON.stringify(studentView.data));assert.ok(studentView.data.timetable.length);
      console.log('PASS faculty My Timetable and faculty class view read the published schedule');
    }
  }

  if(students.length===2){
    for(const student of students){
      const token=jwt.sign({sub:student.userId},env.jwtSecret,{expiresIn:'10m'});
      const view=await request('/students/timetable',{token,role:'student'});
      assert.equal(view.status,200,JSON.stringify(view.data));
      const electiveRows=view.data.timetable.filter(row=>electiveSubjects.some(subject=>(subject.code||subject.subject_code)===row.code));
      assert.ok(electiveRows.length);assert.ok(electiveRows.every(row=>row.code===(student.subject.code||student.subject.subject_code)));
    }
    console.log('PASS two students in one section each see only their confirmed elective group');
  }else console.log('SKIP student elective privacy: this handoff has fewer than two confirmed options in one section.');
  solverRequestState.request=async()=>{throw new Error('simulated unreachable solver');};
  const unreachable=await request('/timetable/config/generate',{method:'POST',body:{departmentId,submissionId:handoff.submission_id,semester}});
  assert.equal(unreachable.status,503);assert.match(unreachable.data.message,/solver could not be reached/i);assert.ok(!JSON.stringify(unreachable.data).includes('simulated unreachable'));
  console.log('PASS unreachable solver returns a friendly retry message without raw errors');
}finally{
  if(server)await new Promise(resolve=>server.close(resolve));
  pool.query=originalQuery;pool.connect=originalConnect;env.timetableSolverUrl=originalSolverUrl;solverRequestState.request=originalSolverRequest;
  await Object.getPrototypeOf(client).query.call(client,'ROLLBACK');client.release();await pool.end();
}
