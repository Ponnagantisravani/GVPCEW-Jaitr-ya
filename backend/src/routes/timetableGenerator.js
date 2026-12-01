import { Router } from '../utils/router.js';
import { requireAuth, allowRoles } from '../middleware/auth.js';
import { pool } from '../config/db.js';
import { checkInput, verifyTimetable } from '../services/timetableSolver.js';
import { parseConfiguration, validateBatch, assignFaculty } from '../../../shared/timetableConfiguration.js';
import { Worker } from 'node:worker_threads';
import { requireDepartment } from '../services/academicAccess.js';
import { env } from '../config/env.js';

function prepare(body) {
 const parsed=typeof body?.text==='string'?parseConfiguration(body.text):{input:body,reasons:[]};
 if(parsed.reasons.length)return parsed;
 if(Array.isArray(parsed.input?.sections))for(const section of parsed.input.sections){
  if(!section)continue;
  for(const key of ['name','room','classTeacher'])if(typeof section[key]==='string')section[key]=section[key].trim();
  if(Array.isArray(section.subjects))for(const subject of section.subjects)if(subject)for(const key of ['teachers','rooms'])if(Array.isArray(subject[key]))subject[key]=subject[key].map(s=>typeof s==='string'?s.trim():s);
 }
 if(Array.isArray(parsed.input?.honours?.rooms))parsed.input.honours.rooms=parsed.input.honours.rooms.map(s=>typeof s==='string'?s.trim():s);
 const reasons=validateBatch(parsed.input,{allowAuto:true});
 if(reasons.length)return {input:parsed.input,reasons};
 const assigned=assignFaculty({...parsed.input,batch:'III CSE'});
 return {input:assigned.input,reasons:[...assigned.reasons,...checkInput(assigned.input)]};
}
let activeSolvers=0;
function solve(input,settings) {
 return new Promise((resolve,reject)=>{
  const worker=new Worker(new URL('../services/timetableWorker.js',import.meta.url),{workerData:{input,settings}});
  const timer=setTimeout(()=>{worker.terminate();reject(Object.assign(new Error('Search timed out. Adjust shared faculty or unavailable periods and retry.'),{status:400}));},65000);
  worker.once('message',result=>{clearTimeout(timer);resolve(result);});worker.once('error',error=>{clearTimeout(timer);reject(error);});worker.once('exit',code=>{clearTimeout(timer);if(code!==0)reject(new Error('Timetable worker stopped. Please retry.'));});
 });
}

export const timetableGeneratorRouter=Router();
timetableGeneratorRouter.use(requireAuth,allowRoles('academic_coordinator'));

const safe = handler => async (req,res) => {
 try { await handler(req,res); }
 catch(error) {
  if(!error.status||error.status>=500) console.error('Timetable setup request failed:',error.code||error.name,error.message);
  res.status(error.status&&error.status<500?error.status:error.status===503?503:500).json({message:error.safeMessage||(error.status&&error.status<500?error.message:'Timetable setup could not be loaded or saved. Please retry.')});
 }
};
export const solverRequestState={request:async (url,payload)=>fetch(`${url.replace(/\/$/,'')}/solve`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(90000)})};
export async function callTimetableSolver(url,payload){
 return solverRequestState.request(url,payload);
}

// Load the latest HOD handoff as the authoritative course/teacher list. The
// handoff is read-only here; availability and timetable rules belong to the
// coordinator and are stored separately for each semester.
timetableGeneratorRouter.get('/config',safe(async(req,res)=>{
 const {departmentId,structureId,semester}=req.query;
 await requireDepartment(req,departmentId);
 const sem=Number(semester);
 if(!Number.isInteger(sem)||sem<1||sem>8)throw Object.assign(new Error('Choose a valid semester.'),{status:400});
 const {rows:handoffs}=await pool.query(`select s.id,s.structure_id,s.version,s.snapshot,s.note,s.submitted_at,st.program,st.regulation
  from hod_assignment_submissions s join syllabus_structures st on st.id=s.structure_id
  where s.department_id=$1 and ($2::uuid is null or s.structure_id=$2::uuid)
  order by s.submitted_at desc,s.version desc limit 1`,[departmentId,structureId||null]);
 const handoff=handoffs[0];
 if(!handoff)throw Object.assign(new Error('No HOD assignment handoff was found. Ask the HOD to send confirmed assignments first.'),{status:404});
 const snapshot=handoff.snapshot;
 const semData=(snapshot.semesters||[]).find(x=>Number(x.semester)===sem);
 if(!semData)throw Object.assign(new Error('The selected semester is not included in this HOD handoff.'),{status:404});
 const academicYear=(semData.subjects||[]).flatMap(s=>s.sections||[]).map(s=>s.academicYear).filter(Boolean).sort().at(-1)||'';
 const [settings,ruleRow,teacherRows,roomPoolRows,labVenueRows]=await Promise.all([
  pool.query('select year_number,settings from generation_settings where department_id=$1 and academic_year=$2 and semester_number=$3',[departmentId,academicYear,sem]),
  pool.query('select rules from generation_rules where department_id=$1 and academic_year=$2 and semester_number=$3',[departmentId,academicYear,sem]),
  pool.query(`select distinct f.id faculty_id,u.full_name,coalesce(to_jsonb(f)->>'designation','Faculty') designation
   from faculty f join users u on u.id=f.user_id
   where f.department_id=$1 and u.active order by u.full_name`,[departmentId]),
  pool.query(`select p.year_number,count(*)::int room_count from room_year_pools p join classrooms c on c.id=p.classroom_id where c.active and not c.is_test and c.room_type='classroom' group by p.year_number`),
  pool.query(`select id,venue_name,year_numbers,active from lab_venues where active order by venue_name`)
 ]);
 const saved=Object.fromEntries(settings.rows.map(row=>[row.year_number,row.settings]));
 const availability=teacherRows.rows.length?await pool.query('select faculty_id,availability from teacher_availability where department_id=$1 and academic_year=$2 and semester_number=$3 and faculty_id=any($4::uuid[])',[departmentId,academicYear,sem,teacherRows.rows.map(t=>t.faculty_id)]):{rows:[]};
 res.json({handoff:{id:handoff.id,structureId:handoff.structure_id,version:handoff.version,submittedAt:handoff.submitted_at,program:handoff.program,regulation:handoff.regulation,note:handoff.note},departmentId,academicYear,semester:sem,years:(snapshot.years||[]).map(y=>({year:y.year,semesters:y.semesters.filter(x=>Number(x.semester)===sem)})),subjects:semData.subjects||[],teachers:teacherRows.rows.map(t=>({...t,availability:availability.rows.find(a=>a.faculty_id===t.faculty_id)?.availability||{preset:'any',days:[1,2,3,4,5,6],maxPerDay:6,maxPerWeek:24,firstPeriodLimit:20}})),settings:saved,rules:ruleRow.rows[0]?.rules||{firstPeriodLimit:2,preferences:{spreadFirstPeriods:'high',noRepeat:'medium',avoidGaps:'medium',maxConsecutive:'medium',fewerRoomChanges:'low',stability:'high'}},roomPools:Object.fromEntries(roomPoolRows.rows.map(x=>[x.year_number,x.room_count])),labVenues:labVenueRows.rows});
}));

timetableGeneratorRouter.put('/config',safe(async(req,res)=>{
 const {departmentId,academicYear,semester,settings,teacherAvailability={},rules={}}=req.body||{};
 await requireDepartment(req,departmentId);
 const sem=Number(semester);
 if(typeof academicYear!=='string'||!academicYear.trim()||academicYear.length>40||!Number.isInteger(sem)||sem<1||sem>8||!settings||typeof settings!=='object'||Array.isArray(settings))throw Object.assign(new Error('Provide a department, academic year, semester, and year settings.'),{status:400});
 const client=await pool.connect();
 try {
  await client.query('BEGIN');
  for(const [key,value] of Object.entries(settings)){
   const year=Number(key);
   if(!Number.isInteger(year)||year<1||year>4||!value||typeof value!=='object'||!Array.isArray(value.days)||!Number.isInteger(Number(value.periodsPerDay))||Number(value.periodsPerDay)<1||Number(value.periodsPerDay)>12)throw Object.assign(new Error('Each year needs working days and a valid periods-per-day value.'),{status:400});
   await client.query(`insert into generation_settings(department_id,academic_year,semester_number,year_number,settings,updated_by)
    values($1,$2,$3,$4,$5::jsonb,$6) on conflict(department_id,academic_year,semester_number,year_number)
    do update set settings=excluded.settings,updated_by=excluded.updated_by,updated_at=now()`,[departmentId,academicYear.trim(),sem,year,JSON.stringify(value),req.user.sub]);
  }
  for(const [facultyId,value] of Object.entries(teacherAvailability)){
   if(!value||typeof value!=='object'||!Array.isArray(value.days)||!Number.isInteger(Number(value.maxPerDay))||!Number.isInteger(Number(value.maxPerWeek))||!Number.isInteger(Number(value.firstPeriodLimit)))throw Object.assign(new Error('Teacher availability values are incomplete.'),{status:400});
   const exists=await client.query('select 1 from faculty where id=$1 and department_id=$2',[facultyId,departmentId]);
   if(!exists.rowCount)throw Object.assign(new Error('A selected teacher is outside this department.'),{status:403});
   await client.query(`insert into teacher_availability(department_id,academic_year,semester_number,faculty_id,availability,updated_by)
    values($1,$2,$3,$4,$5::jsonb,$6) on conflict(department_id,academic_year,semester_number,faculty_id)
    do update set availability=excluded.availability,updated_by=excluded.updated_by,updated_at=now()`,[departmentId,academicYear.trim(),sem,facultyId,JSON.stringify(value),req.user.sub]);
  }
  await client.query(`insert into generation_rules(department_id,academic_year,semester_number,rules,updated_by)
   values($1,$2,$3,$4::jsonb,$5) on conflict(department_id,academic_year,semester_number)
   do update set rules=excluded.rules,updated_by=excluded.updated_by,updated_at=now()`,[departmentId,academicYear.trim(),sem,JSON.stringify(rules),req.user.sub]);
  await client.query('COMMIT');res.json({saved:true});
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}));

timetableGeneratorRouter.post('/config/generate',safe(async(req,res)=>{
 const {departmentId,structureId,semester,previous=[]}=req.body||{};
 await requireDepartment(req,departmentId);
 const sem=Number(semester);
 if(!structureId||!Number.isInteger(sem)||sem<1||sem>8)throw Object.assign(new Error('Choose a valid HOD handoff and semester.'),{status:400});
 if(!env.timetableSolverUrl)throw Object.assign(new Error('The timetable solver is not connected yet. Save the setup and ask the administrator to connect the solver service.'),{status:503,safeMessage:'The timetable solver is not connected yet. Save the setup and ask the administrator to connect the solver service.'});
 const handoff=(await pool.query(`select s.id,s.snapshot,s.note,st.status from hod_assignment_submissions s join syllabus_structures st on st.id=s.structure_id where s.structure_id=$1 and s.department_id=$2 order by s.version desc limit 1`,[structureId,departmentId])).rows[0];
 if(!handoff)throw Object.assign(new Error('The HOD handoff was not found for this department.'),{status:404});
 const snapshot=handoff.snapshot,term=(snapshot.semesters||[]).find(x=>Number(x.semester)===sem);
 if(!term||!term.subjects?.length)throw Object.assign(new Error('The HOD handoff has no assignments for this semester.'),{status:409});
 if(!term.complete)throw Object.assign(new Error('The HOD has not confirmed every subject assignment for this semester.'),{status:409});
 const academicYear=term.subjects.flatMap(s=>s.sections||[]).map(x=>x.academicYear).filter(Boolean).sort().at(-1)||'';
 const [yearRows,availabilityRows,ruleRow,facultyRows,venueRows,roomPoolRows,venueRoomRows,subjectMetaRows]=await Promise.all([
  pool.query('select year_number,settings from generation_settings where department_id=$1 and academic_year=$2 and semester_number=$3',[departmentId,academicYear,sem]),
  pool.query('select faculty_id,availability from teacher_availability where department_id=$1 and academic_year=$2 and semester_number=$3',[departmentId,academicYear,sem]),
  pool.query('select rules from generation_rules where department_id=$1 and academic_year=$2 and semester_number=$3',[departmentId,academicYear,sem]),
  pool.query(`select f.id,f.department_id,u.full_name from faculty f join users u on u.id=f.user_id where f.department_id=$1 and u.active`,[departmentId]),
  pool.query('select id,year_numbers,active from lab_venues where active order by venue_name'),
  pool.query(`select p.year_number,p.classroom_id,c.room_code from room_year_pools p join classrooms c on c.id=p.classroom_id where c.active and not c.is_test and c.room_type='classroom' order by p.year_number,c.room_code`),
  pool.query(`select venue_id,classroom_id from lab_venue_rooms order by venue_id,classroom_id`),
  pool.query('select id,subject_id,elective_block_key from semester_subjects where structure_id=$1 and semester=$2',[structureId,sem])
 ]);
 const yearSettings=Object.fromEntries(yearRows.rows.map(x=>[Number(x.year_number),x.settings]));
 const requiredYears=[...new Set((snapshot.years||[]).flatMap(y=>(y.semesters||[]).filter(t=>Number(t.semester)===sem).map(()=>Number(y.year))))];
 const missingYears=requiredYears.filter(y=>!yearSettings[y]);
 if(missingYears.length)throw Object.assign(new Error(`Save working hours for Year ${missingYears.join(', Year ')} before generating.`),{status:409});
 const yearInfo=Object.fromEntries((snapshot.years||[]).map(y=>[Number(y.year),yearSettings[Number(y.year)]]));
 const classMap=new Map();
 for(const subject of term.subjects)for(const section of subject.sections||[])if(section.sectionId){classMap.set(section.sectionId,{id:section.sectionId,year:Number(term.year||Math.ceil(sem/2)),name:section.sectionName,days:yearInfo[Number(term.year||Math.ceil(sem/2))]?.days||[1,2,3,4,5,6],periodsPerDay:Number(yearInfo[Number(term.year||Math.ceil(sem/2))]?.periodsPerDay||6),lunchAfter:Number(yearInfo[Number(term.year||Math.ceil(sem/2))]?.lunchAfter||3)});}
 const availabilityById=new Map(availabilityRows.rows.map(x=>[x.faculty_id,x.availability]));
 const facultyById=new Map(facultyRows.rows.map(x=>[x.id,x]));
 const tasks=[];
 for(const subject of term.subjects){
  const kind=subject.type==='lab'?'lab':'theory',hours=Number(subject.periodsPerWeek||0),span=kind==='lab'?3:1;
  if(kind==='lab'&&hours%3)throw Object.assign(new Error(`${subject.code}: lab periods must be a multiple of three.`),{status:409});
  const occurrenceCount=hours/span,aligned=['elective','honours'].includes(subject.type);
  for(let occurrence=0;occurrence<occurrenceCount;occurrence++){
   const groups=new Map();
   for(const section of subject.sections||[]){if(!section.confirmed||!section.facultyId)continue;const key=['honours','elective'].includes(subject.type)?section.facultyId:`${section.sectionId}|${section.facultyId}`;if(!groups.has(key))groups.set(key,{teacherId:section.facultyId,classIds:[]});groups.get(key).classIds.push(section.sectionId);}
   for(const group of groups.values()){
    const id=`${subject.id}:${occurrence}:${group.classIds.slice().sort().join(',')}`;
    const metaSubject=subjectMetaRows.rows.find(x=>x.id===subject.id);const blockKey=subject.type==='elective'?(subject.electiveBlockKey||metaSubject?.elective_block_key||`year-${term.year||Math.ceil(sem/2)}-semester-${sem}-electives`):null;
    // A small deterministic set of assistant candidates keeps CP-SAT's lab
    // assignment model bounded while still allowing the solver to avoid clashes.
    const secondPersonCandidates=facultyRows.rows.map(f=>f.id).filter(fid=>fid!==group.teacherId).slice(0,3);
    const event={key:id,alignmentKey:subject.type==='honours'?`honours:${occurrence}`:blockKey?`elective:${blockKey}:${occurrence}`:'',classIds:group.classIds,subjectId:subject.id,subjectName:subject.code,teacherIds:[group.teacherId],secondPersonOptions:kind==='lab'?secondPersonCandidates:[],periodCount:span,type:subject.type==='honours'?'honours':blockKey?'elective':kind,electiveBlockKey:blockKey,roomIds:kind==='lab'?undefined:roomPoolRows.rows.filter(x=>x.year_number===Number(term.year||Math.ceil(sem/2))).map(x=>x.classroom_id)};
    const classYear=classMap.get(group.classIds[0])?.year;
    if(subject.type==='honours'&&Number(yearInfo[classYear]?.periodsPerDay)===7&&/honou?r/i.test(String(yearInfo[classYear]?.special||''))){
     event.fixedPeriod=7;
     const honorDays=classMap.get(group.classIds[0])?.days||[];
     if(occurrenceCount===honorDays.length&&honorDays[occurrence])event.fixedDay=honorDays[occurrence];
    }
    tasks.push(event);
   }
  }
 }
 const teacherIds=new Set(tasks.flatMap(t=>t.teacherIds.concat(t.secondPersonOptions||[])));
 const globalFirstLimit=Number(ruleRow.rows[0]?.rules?.firstPeriodLimit??20);
 const teachers=[...teacherIds].map(id=>{const av=availabilityById.get(id)||{};return {id,name:facultyById.get(id)?.full_name||'Faculty',preset:av.preset||'any',days:av.days||[1,2,3,4,5,6],availableSlots:av.customSlots||undefined,maxPerDay:Number(av.maxPerDay??6),maxPerWeek:Number(av.maxPerWeek??24),firstPeriodLimit:Math.min(Number(av.firstPeriodLimit??globalFirstLimit),globalFirstLimit),unavailableSlots:av.unavailableSlots||[]};});
 const weightKeys={spreadFirstPeriods:'firstPeriodFairness',noRepeat:'sameSubjectPerDay',avoidGaps:'teacherGaps',maxConsecutive:'maxConsecutive',stability:'stability'};
 const periodList=[...new Set([...classMap.values()].flatMap(c=>Array.from({length:c.periodsPerDay},(_,i)=>`${c.year}:${i+1}`)))].map(key=>{const [year,period]=key.split(':').map(Number),settings=yearInfo[year]||{};return {year,period,start:periodClock(settings,period),end:periodEndClock(settings,period,1)};});
 const electiveBlocks=[...new Set(tasks.map(t=>t.electiveBlockKey).filter(Boolean))].map(key=>({key,groups:tasks.filter(t=>t.electiveBlockKey===key).map(t=>({taskKey:t.key,subjectId:t.subjectId,classIds:t.classIds,teacherId:t.teacherIds[0],roomIds:t.roomIds}))}));
 const payload={years:[...new Set([...classMap.values()].map(c=>c.year))].map(year=>({year,settings:yearInfo[year]})),periods:periodList,classes:[...classMap.values()],tasks,teachers,rooms:roomPoolRows.rows.map(x=>({id:x.classroom_id,year:x.year_number,active:true})),secondPersons:teachers.map(t=>({id:t.id})),labVenues:venueRows.rows.map(v=>({id:v.id,years:v.year_numbers,active:v.active,roomIds:venueRoomRows.rows.filter(r=>r.venue_id===v.id).map(r=>r.classroom_id)})),electiveBlocks,lockedCells:[],fixedEvents:[],previous:Array.isArray(previous)?previous:[],weights:Object.fromEntries(Object.entries(ruleRow.rows[0]?.rules?.preferences||{}).map(([k,v])=>[weightKeys[k]||k,v==='High'?5:v==='Medium'?3:1])),timeLimitSeconds:20,randomSeed:42};
 if(req.body?.previousVersionId){
  const prior=(await pool.query(`select id,solver_input,solver_result,department_id,academic_year,semester_number from timetable_schedule_versions where id=$1`,[req.body.previousVersionId])).rows[0];
  if(!prior||prior.department_id!==departmentId||prior.academic_year!==academicYear||Number(prior.semester_number)!==sem)throw Object.assign(new Error('Choose a previous timetable from the same department, year, and semester.'),{status:400});
  await requireDepartment(req,prior.department_id);
  payload.previous=(prior.solver_result?.events||[]).map(e=>({taskKey:e.key,day:e.day,period:e.period,roomId:e.roomId||null}));
  const locked=(await pool.query(`select distinct e.id,e.event_key,e.day_of_week,e.period_start,g.group_key from timetable_schedule_locked_cells l join timetable_schedule_events e on e.id=l.event_id left join timetable_schedule_elective_groups g on g.event_id=e.id where l.version_id=$1`,[prior.id])).rows;
  for(const lock of locked){const keys=lock.group_key?[lock.group_key]:[lock.event_key];for(const taskKey of keys)payload.lockedCells.push({taskKey,day:lock.day_of_week,period:lock.period_start});}
 }
 const db=await pool.connect();let runId;
 try{runId=(await db.query(`insert into generation_runs(department_id,academic_year,semester_number,inputs_snapshot,status,created_by) values($1,$2,$3,$4::jsonb,'solving',$5) returning id`,[departmentId,academicYear,sem,JSON.stringify(payload),req.user.sub])).rows[0].id;}finally{db.release();}
 let result;
 try{
  const response=await solverRequestState.request(env.timetableSolverUrl,payload);
  result=await response.json();
  if(!response.ok)throw Object.assign(new Error(result.detail||'Solver rejected the timetable inputs.'),{status:response.status===422?422:503});
 }catch(error){await pool.query(`update generation_runs set status='failed',explanation=$2 where id=$1`,[runId,'The timetable solver could not be reached. Please retry after the service is available.']);throw Object.assign(new Error('The timetable solver could not be reached. Please retry after the service is available.'),{status:503,safeMessage:'The timetable solver could not be reached. Please retry after the service is available.'});}
 const expected=new Map(payload.tasks.map(task=>[task.key,task]));
 if(result.status==='feasible'){
  const seen=new Set();
  if(!Array.isArray(result.events))throw Object.assign(new Error('The solver returned an invalid schedule. Retry generation.'),{status:503});
  for(const event of result.events){
   const task=expected.get(event.key);
   if(!task||seen.has(event.key)||Number(event.periodCount)!==Number(task.periodCount)||!Array.isArray(event.classIds)||[...event.classIds].sort().join('|')!==[...task.classIds].sort().join('|')||!Array.isArray(event.teacherIds)||event.teacherIds.join('|')!==task.teacherIds.join('|')||!Number.isInteger(Number(event.day))||!Number.isInteger(Number(event.period))||Number(event.day)<1||Number(event.day)>6||Number(event.period)<1){
    await pool.query("update generation_runs set status='failed',explanation=$2 where id=$1",[runId,'The solver returned a schedule that did not match its saved inputs.']);
    throw Object.assign(new Error('The solver returned a schedule that did not match its saved inputs. Retry generation.'),{status:503});
   }
   seen.add(event.key);
  }
  if(seen.size!==expected.size){await pool.query("update generation_runs set status='failed',explanation=$2 where id=$1",[runId,'The solver omitted one or more required assignments.']);throw Object.assign(new Error('The solver omitted one or more required assignments. Retry generation.'),{status:503});}
 }
 const status=result.status==='feasible'?'succeeded':'infeasible';
 await pool.query('update generation_runs set status=$2,result_snapshot=$3::jsonb,solve_time_ms=$4,explanation=$5 where id=$1',[runId,status,JSON.stringify(result),Number(result.solveTimeMs||0),result.explanation||null]);
 let scheduleVersionId=null;
 if(status==='succeeded'){
  const client=await pool.connect();
  try{
   await client.query('begin');
   const versionNumber=Number((await client.query('select coalesce(max(version_number),0)+1 n from timetable_schedule_versions where department_id=$1 and academic_year=$2 and semester_number=$3',[departmentId,academicYear,sem])).rows[0].n);
   const version=(await client.query(`insert into timetable_schedule_versions(department_id,academic_year,semester_number,structure_id,handoff_submission_id,version_number,status,settings_snapshot,solver_input,solver_result,created_by)
    values($1,$2,$3,$4,$5,$6,'draft',$7::jsonb,$8::jsonb,$9::jsonb,$10) returning id`,[departmentId,academicYear,sem,structureId,handoff.id,versionNumber,JSON.stringify({years:yearInfo,semester:sem}),JSON.stringify(payload),JSON.stringify(result),req.user.sub])).rows[0];
   scheduleVersionId=version.id;
   const subjectMeta=new Map(subjectMetaRows.rows.map(s=>[s.id,s]));
   const electiveEvents=new Map();
   const eventIdByTask=new Map();
   for(const event of result.events){
    const task=expected.get(event.key), meta=subjectMeta.get(event.subjectId);
    if(task?.electiveBlockKey){const key=`${task.alignmentKey}:${event.day}:${event.period}`;if(!electiveEvents.has(key))electiveEvents.set(key,{task,events:[]});electiveEvents.get(key).events.push(event);continue;}
    eventIdByTask.set(event.key,await insertScheduleEvent(client,version.id,event,task,meta,venueRoomRows.rows,yearInfo,classMap));
   }
   for(const {task,events} of electiveEvents.values()){
    const first=events[0],clockSettings=yearInfo[classMap.get(first.classIds[0])?.year]||{},eventId=(await client.query(`insert into timetable_schedule_events(version_id,event_key,event_type,subject_id,title,day_of_week,period_start,period_end,entry_type,metadata)
      values($1,$2,'elective_block',null,$3,$4,$5,$5,'class',$6::jsonb) returning id`,[version.id,`elective:${task.electiveBlockKey}:${first.day}:${first.period}`,task.electiveBlockKey,first.day,first.period,JSON.stringify({startTime:periodClock(clockSettings,first.period),endTime:periodEndClock(clockSettings,first.period,1)})])).rows[0].id;
    for(const event of events){const option=expected.get(event.key),meta=subjectMeta.get(event.subjectId),facultyId=event.teacherIds[0];
     eventIdByTask.set(event.key,eventId);
     const g=(await client.query(`insert into timetable_schedule_elective_groups(event_id,group_key,group_name,semester_subject_id,faculty_id) values($1,$2,$3,$4,$5) returning id`,[eventId,event.key,option.subjectName,meta.id,facultyId])).rows[0].id;
     for(const sectionId of event.classIds){await client.query('insert into timetable_schedule_elective_group_sections(group_id,academic_section_id) values($1,$2) on conflict do nothing',[g,sectionId]);await client.query('insert into timetable_schedule_event_sections(event_id,academic_section_id) values($1,$2) on conflict do nothing',[eventId,sectionId]);}
     if(event.roomId)await client.query('insert into timetable_schedule_elective_group_rooms(group_id,classroom_id) values($1,$2) on conflict do nothing',[g,event.roomId]);
     await client.query("insert into timetable_schedule_event_staff(event_id,faculty_id,staff_role) values($1,$2,'main') on conflict do nothing",[eventId,facultyId]);
     const choices=await client.query(`select c.id choice_id,c.student_id from student_elective_choices c where c.status='confirmed' and c.semester_subject_id=$1 and c.block_key=$2 and c.academic_section_id=any($3::uuid[])`,[meta.id,task.electiveBlockKey,event.classIds]);
     for(const choice of choices.rows)await client.query('insert into timetable_schedule_elective_group_students(group_id,student_id,elective_choice_id) values($1,$2,$3) on conflict do nothing',[g,choice.student_id,choice.choice_id]);
    }
   }
   for(const lock of payload.lockedCells||[]){const scheduled=result.events.find(event=>event.key===lock.taskKey),eventId=eventIdByTask.get(lock.taskKey);if(!scheduled||!eventId)continue;
    for(let period=Number(lock.period);period<Number(lock.period)+Number(scheduled.periodCount);period++)for(const sectionId of scheduled.classIds||[])
     await client.query('insert into timetable_schedule_locked_cells(version_id,academic_section_id,day_of_week,period,event_id,locked_by) values($1,$2,$3,$4,$5,$6) on conflict do nothing',[version.id,sectionId,lock.day,period,eventId,req.user.sub]);
   }
   await client.query('update generation_runs set schedule_version_id=$2 where id=$1',[runId,version.id]);
   await client.query('commit');
  }catch(error){await client.query('rollback');throw error;}finally{client.release();}
 }
 res.status(status==='succeeded'?200:422).json({runId,scheduleVersionId,...result,academicYear,semester:sem,departmentId,summary:{events:result.events?.length||0,teacherClashes:0,labBlocks:(result.events||[]).filter(x=>x.type==='lab').length,electiveBlocks:new Set((result.events||[]).map(x=>x.alignmentKey).filter(Boolean)).size}});
}));

function periodClock(settings,period){
 const [hh,mm]=String(settings?.firstPeriodStart||'08:40').split(':').map(Number);let mins=hh*60+mm+(period-1)*Number(settings?.periodLength||50);if(period>Number(settings?.lunchAfter||3))mins+=Number(settings?.lunchDuration||50);return `${String(Math.floor(mins/60)%24).padStart(2,'0')}:${String(mins%60).padStart(2,'0')}:00`;
}
function periodEndClock(settings,period,length){const start=periodClock(settings,period+length-1).split(':').map(Number);let mins=start[0]*60+start[1]+Number(settings?.periodLength||50);return `${String(Math.floor(mins/60)%24).padStart(2,'0')}:${String(mins%60).padStart(2,'0')}:00`;}
async function insertScheduleEvent(db,versionId,event,task,meta,venueRoomRows,yearInfo,classMap){
 const settings=yearInfo[classMap.get(event.classIds?.[0])?.year]||{};
 const title=task.subjectName||event.subjectName||'Class';
 const row=(await db.query(`insert into timetable_schedule_events(version_id,event_key,event_type,semester_subject_id,subject_id,title,day_of_week,period_start,period_end,entry_type,lab_venue_id,metadata)
  values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) returning id`,[versionId,event.key,event.type==='honours'?'fixed':'class',meta?.id,meta?.subject_id,title,event.day,event.period,event.period+event.periodCount-1,event.type==='lab'?'lab':'class',event.labVenueId,JSON.stringify({startTime:periodClock(settings,event.period),endTime:periodEndClock(settings,event.period,event.periodCount),roomId:event.roomId||null,periodCount:event.periodCount})])).rows[0];
 for(const sectionId of event.classIds||[])await db.query('insert into timetable_schedule_event_sections(event_id,academic_section_id) values($1,$2) on conflict do nothing',[row.id,sectionId]);
 for(let i=0;i<(event.teacherIds||[]).length;i++)await db.query('insert into timetable_schedule_event_staff(event_id,faculty_id,staff_role) values($1,$2,$3) on conflict do nothing',[row.id,event.teacherIds[i],i?'assistant':'main']);
 for(const id of event.secondPersonIds||[])await db.query("insert into timetable_schedule_event_staff(event_id,faculty_id,staff_role) values($1,$2,'second_person') on conflict do nothing",[row.id,id]);
 if(event.labVenueId){for(const room of venueRoomRows.filter(x=>x.venue_id===event.labVenueId))await db.query("insert into timetable_schedule_event_rooms(event_id,classroom_id,room_role) values($1,$2,'lab') on conflict do nothing",[row.id,room.classroom_id]);}
 else if(event.roomId)await db.query("insert into timetable_schedule_event_rooms(event_id,classroom_id,room_role) values($1,$2,'classroom') on conflict do nothing",[row.id,event.roomId]);
 return row.id;
}

// Register these fixed paths before the legacy UUID catch-all below.
const loadSolverRun=safe(async(req,res)=>{
 const {rows}=await pool.query(`select id,department_id,academic_year,semester_number,status,solve_time_ms,explanation,result_snapshot,created_at
  from generation_runs where id=$1`,[req.params.id]);
 const run=rows[0];
 if(!run)throw Object.assign(new Error('Solver run not found.'),{status:404});
 await requireDepartment(req,run.department_id);
 res.json({run});
});
const saveReviewedRun=safe(async(req,res)=>{
 const events=req.body?.events;
 if(!Array.isArray(events)||events.length>5000)throw Object.assign(new Error('Provide the reviewed event list.'),{status:400});
 const client=await pool.connect();
 try{
  await client.query('begin');
  const row=(await client.query('select id,department_id,status,inputs_snapshot,result_snapshot,schedule_version_id from generation_runs where id=$1 for update',[req.params.id])).rows[0];
  if(!row)throw Object.assign(new Error('Solver run not found.'),{status:404});
  await requireDepartment(req,row.department_id,client);
  if(row.status!=='succeeded')throw Object.assign(new Error('Only a successful solver run can be reviewed.'),{status:409});
  const tasks=new Map((row.inputs_snapshot.tasks||[]).map(x=>[x.key,x]));
  if(events.length!==tasks.size)throw Object.assign(new Error('The reviewed schedule must keep every required assignment.'),{status:400});
  const keys=new Set();
  for(const event of events){
   const task=tasks.get(event.key);
   if(!task||keys.has(event.key)||event.periodCount!==task.periodCount||[...event.classIds||[]].sort().join('|')!==[...task.classIds].sort().join('|')||[...event.teacherIds||[]].sort().join('|')!==[...task.teacherIds].sort().join('|')||!Number.isInteger(event.day)||event.day<1||event.day>6||!Number.isInteger(event.period)||event.period<1)throw Object.assign(new Error('The reviewed placements must match the confirmed HOD assignments.'),{status:400});
   const cls=(row.inputs_snapshot.classes||[]).find(x=>x.id===event.classIds[0]);
   if(!cls||event.period+event.periodCount-1>cls.periodsPerDay||!cls.days.includes(event.day))throw Object.assign(new Error('A reviewed placement falls outside the class working hours.'),{status:400});
   if(event.periodCount===3&&(event.period!==1&&event.period!==Number(cls.lunchAfter)+1||!event.labVenueId||!Array.isArray(event.secondPersonIds)||event.secondPersonIds.length!==1||event.secondPersonIds[0]===event.teacherIds[0]))throw Object.assign(new Error('A lab needs a valid half-day start, venue, and second person.'),{status:400});
   if(event.roomId&&!row.inputs_snapshot.rooms?.some(r=>r.id===event.roomId))throw Object.assign(new Error('Choose a classroom from Rooms and Labs.'),{status:400});
   for(const tid of [...(event.teacherIds||[]),...(event.secondPersonIds||[])]){const t=(row.inputs_snapshot.teachers||[]).find(x=>x.id===tid);if(!t)throw Object.assign(new Error('Choose a teacher from the confirmed assignments.'),{status:400});if(t.availableSlots&&!Array.from({length:event.periodCount},(_,i)=>[event.day,event.period+i]).every(slot=>t.availableSlots.some(x=>Number(x[0])===slot[0]&&Number(x[1])===slot[1])))throw Object.assign(new Error(`${t.name} is unavailable in that period.`),{status:409});}
   keys.add(event.key);
  }
  for(let i=0;i<events.length;i++)for(let j=i+1;j<events.length;j++){
   const a=events[i],b=events[j];if(a.day!==b.day)continue;
   const overlap=a.period<b.period+b.periodCount&&b.period<a.period+a.periodCount;if(!overlap)continue;
   const resourceOverlap=(a.classIds||[]).some(x=>b.classIds?.includes(x))||[...(a.teacherIds||[]),...(a.secondPersonIds||[])].some(x=>[...(b.teacherIds||[]),...(b.secondPersonIds||[])].includes(x))||(a.labVenueId&&a.labVenueId===b.labVenueId)||(a.roomId&&a.roomId===b.roomId);
   if(resourceOverlap)throw Object.assign(new Error('The reviewed placements contain a class, teacher, or lab venue collision.'),{status:409});
  }
  const savedResult={...row.result_snapshot,events};await client.query('update generation_runs set result_snapshot=$2::jsonb where id=$1',[row.id,JSON.stringify(savedResult)]);
  if(row.schedule_version_id){const version=(await client.query('select settings_snapshot from timetable_schedule_versions where id=$1 for update',[row.schedule_version_id])).rows[0];const settings=version?.settings_snapshot?.years||{};
   for(const event of events){const key=tasks.get(event.key),classInfo=(row.inputs_snapshot.classes||[]).find(x=>x.id===event.classIds[0]),clock=settings[classInfo?.year]||{};const targets=await client.query(`select distinct e.id from timetable_schedule_events e left join timetable_schedule_elective_groups g on g.event_id=e.id where e.version_id=$1 and (e.event_key=$2 or g.group_key=$2)`,[row.schedule_version_id,event.key]);for(const target of targets.rows){const id=target.id;await client.query(`update timetable_schedule_events set day_of_week=$2,period_start=$3,period_end=$3::int+$4::int,metadata=metadata||$5::jsonb where id=$1`,[id,event.day,event.period,event.periodCount-1,JSON.stringify({startTime:periodClock(clock,event.period),endTime:periodEndClock(clock,event.period,event.periodCount),roomId:event.roomId||null})]);await client.query('delete from timetable_schedule_locked_cells where event_id=$1',[id]);if(event.locked){for(let p=event.period;p<event.period+event.periodCount;p++){for(const sid of event.classIds||[])await client.query('insert into timetable_schedule_locked_cells(version_id,academic_section_id,day_of_week,period,event_id,locked_by) values($1,$2,$3,$4,$5,$6)',[row.schedule_version_id,sid,event.day,p,id,req.user.sub]);for(const fid of [...(event.teacherIds||[]),...(event.secondPersonIds||[])])await client.query('insert into timetable_schedule_locked_cells(version_id,faculty_id,day_of_week,period,event_id,locked_by) values($1,$2,$3,$4,$5,$6)',[row.schedule_version_id,fid,event.day,p,id,req.user.sub]);if(event.roomId)await client.query('insert into timetable_schedule_locked_cells(version_id,classroom_id,day_of_week,period,event_id,locked_by) values($1,$2,$3,$4,$5,$6)',[row.schedule_version_id,event.roomId,event.day,p,id,req.user.sub]);}}}}
   await client.query('update timetable_schedule_versions set solver_result=$2::jsonb,updated_at=now() where id=$1',[row.schedule_version_id,JSON.stringify(savedResult)]);
  }
  await client.query('commit');res.json({saved:true,runId:row.id,events});
 }catch(error){await client.query('rollback');throw error;}finally{client.release();}
});
timetableGeneratorRouter.get('/config/runs/:id([0-9a-fA-F-]{36})',loadSolverRun);
timetableGeneratorRouter.patch('/config/runs/:id([0-9a-fA-F-]{36})',saveReviewedRun);

timetableGeneratorRouter.get('/config/versions',safe(async(req,res)=>{
 const {departmentId,academicYear,semester}=req.query;await requireDepartment(req,departmentId);const sem=Number(semester);
 const versions=await pool.query(`select v.id,v.version_number,v.status,v.created_at,v.published_at,v.handoff_submission_id,
  (select count(*)::int from timetable_schedule_events e where e.version_id=v.id) event_count
  from timetable_schedule_versions v where v.department_id=$1 and ($2::text is null or v.academic_year=$2) and v.semester_number=$3 order by v.version_number desc`,[departmentId,academicYear||null,sem]);res.json({versions:versions.rows});
}));
timetableGeneratorRouter.get('/config/versions/:id([0-9a-fA-F-]{36})',safe(async(req,res)=>{
 const row=(await pool.query(`select * from timetable_schedule_versions where id=$1`,[req.params.id])).rows[0];if(!row)throw Object.assign(new Error('Timetable version was not found.'),{status:404});await requireDepartment(req,row.department_id);
 const events=await pool.query(`select e.*,coalesce((select json_agg(json_build_object('id',x.id,'name',x.section_name,'year',x.year_number,'semester',x.semester_number) order by x.section_name) from timetable_schedule_event_sections es join academic_sections x on x.id=es.academic_section_id where es.event_id=e.id),'[]'::json) sections,
  coalesce((select json_agg(json_build_object('id',f.id,'name',u.full_name,'role',s.staff_role) order by s.staff_role,u.full_name) from timetable_schedule_event_staff s join faculty f on f.id=s.faculty_id join users u on u.id=f.user_id where s.event_id=e.id),'[]'::json) staff,
  coalesce((select json_agg(json_build_object('id',c.id,'name',c.room_code,'role',r.room_role)) from timetable_schedule_event_rooms r join classrooms c on c.id=r.classroom_id where r.event_id=e.id),'[]'::json) rooms,
  coalesce((select json_agg(json_build_object('id',g.id,'key',g.group_key,'name',g.group_name,'subjectId',g.semester_subject_id,'facultyId',g.faculty_id,
   'sections',(select coalesce(json_agg(json_build_object('id',x.id,'name',x.section_name)),'[]'::json) from timetable_schedule_elective_group_sections gs join academic_sections x on x.id=gs.academic_section_id where gs.group_id=g.id),
   'rooms',(select coalesce(json_agg(c.room_code),'[]'::json) from timetable_schedule_elective_group_rooms gr join classrooms c on c.id=gr.classroom_id where gr.group_id=g.id),
   'students',(select count(*)::int from timetable_schedule_elective_group_students st where st.group_id=g.id)) order by g.group_name) from timetable_schedule_elective_groups g where g.event_id=e.id),'[]'::json) elective_groups
  from timetable_schedule_events e where e.version_id=$1 order by e.day_of_week,e.period_start,e.title`,[row.id]);for(const e of events.rows)e.locked=Boolean((await pool.query('select 1 from timetable_schedule_locked_cells where event_id=$1 limit 1',[e.id])).rowCount);res.json({version:row,events:events.rows});
}));
timetableGeneratorRouter.patch('/config/versions/:id([0-9a-fA-F-]{36})/events/:eventId([0-9a-fA-F-]{36})',safe(async(req,res)=>{
 const {day,period,locked}=req.body||{};if(!Number.isInteger(day)||day<1||day>6||!Number.isInteger(period)||period<1||typeof locked!=='boolean')throw Object.assign(new Error('Choose a valid day, period, and lock state.'),{status:400});
 const db=await pool.connect();try{await db.query('begin');const version=(await db.query('select * from timetable_schedule_versions where id=$1 for update',[req.params.id])).rows[0];if(!version)throw Object.assign(new Error('Timetable version was not found.'),{status:404});await requireDepartment(req,version.department_id,db);if(version.status!=='draft')throw Object.assign(new Error('Only draft timetable cells can be edited.'),{status:409});
  const e=(await db.query(`select e.*,coalesce(array_agg(distinct es.academic_section_id) filter(where es.academic_section_id is not null),'{}') section_ids from timetable_schedule_events e left join timetable_schedule_event_sections es on es.event_id=e.id where e.id=$1 and e.version_id=$2 group by e.id`,[req.params.eventId,version.id])).rows[0];if(!e)throw Object.assign(new Error('Timetable event was not found.'),{status:404});
  const sections=await db.query('select id,year_number,periodsPerDay from (select x.id,x.year_number,(v.settings_snapshot->\'years\'->x.year_number::text->>\'periodsPerDay\')::int periodsPerDay from academic_sections x cross join timetable_schedule_versions v where x.id=any($1::uuid[]) and v.id=$2) q',[e.section_ids,version.id]);
  const maxPeriods=Math.min(...sections.rows.map(x=>x.periodsperday||12));if(period+Number(e.period_end-e.period_start)>maxPeriods||sections.rows.some(x=>!((version.settings_snapshot?.years?.[x.year_number]?.days)||[1,2,3,4,5,6]).includes(day)))throw Object.assign(new Error('That placement falls outside the class working days or periods.'),{status:409});
  if(e.entry_type==='lab'&&period!==1&&period!==Number(version.settings_snapshot?.years?.[sections.rows[0]?.year_number]?.lunchAfter||3)+1)throw Object.assign(new Error('A lab must stay inside the forenoon or afternoon.'),{status:409});
  const all=(await db.query(`select e.id,e.day_of_week,e.period_start,e.period_end,
    coalesce(array_agg(distinct es.academic_section_id) filter(where es.academic_section_id is not null),'{}') sections,
    coalesce(array_agg(distinct st.faculty_id) filter(where st.faculty_id is not null),'{}') staff,
    coalesce(array_agg(distinct r.classroom_id) filter(where r.classroom_id is not null),'{}') rooms
    from timetable_schedule_events e left join timetable_schedule_event_sections es on es.event_id=e.id left join timetable_schedule_event_staff st on st.event_id=e.id left join timetable_schedule_event_rooms r on r.event_id=e.id where e.version_id=$1 group by e.id`,[version.id])).rows;
  const current={id:e.id,day,period,end:period+(e.period_end-e.period_start),sections:e.section_ids,staff:[],rooms:[]};const resource=(await db.query(`select coalesce(array_agg(distinct faculty_id),'{}') staff from timetable_schedule_event_staff where event_id=$1`,[e.id])).rows[0];current.staff=resource.staff;current.rooms=(await db.query('select classroom_id from timetable_schedule_event_rooms where event_id=$1',[e.id])).rows.map(x=>x.classroom_id);
  for(const other of all){if(other.id===e.id||Number(other.day_of_week)!==day||!(period<Number(other.period_end)+1&&Number(other.period_start)<current.end+1))continue;if(other.sections.some(x=>current.sections.includes(x))||other.staff.some(x=>current.staff.includes(x))||other.rooms.some(x=>current.rooms.includes(x)))throw Object.assign(new Error('Conflict Detection found a class, teacher, or room clash in that period.'),{status:409});}
  const settings=version.settings_snapshot?.years?.[sections.rows[0]?.year_number]||{},start=periodClock(settings,period),end=periodEndClock(settings,period,Number(e.period_end-e.period_start+1));
  await db.query(`update timetable_schedule_events set day_of_week=$2,period_start=$3,period_end=$3::int+$4::int,metadata=metadata||$5::jsonb where id=$1`,[e.id,day,period,Number(e.period_end-e.period_start),JSON.stringify({startTime:start,endTime:end})]);
  await db.query('delete from timetable_schedule_locked_cells where event_id=$1',[e.id]);
  if(locked){const groups=(await db.query('select id from timetable_schedule_elective_groups where event_id=$1',[e.id])).rows;for(const p of Array.from({length:Number(e.period_end-e.period_start+1)},(_,i)=>period+i)){
   for(const sectionId of e.section_ids)await db.query('insert into timetable_schedule_locked_cells(version_id,academic_section_id,day_of_week,period,event_id,locked_by) values($1,$2,$3,$4,$5,$6)',[version.id,sectionId,day,p,e.id,req.user.sub]);
   for(const facultyId of current.staff)await db.query('insert into timetable_schedule_locked_cells(version_id,faculty_id,day_of_week,period,event_id,locked_by) values($1,$2,$3,$4,$5,$6)',[version.id,facultyId,day,p,e.id,req.user.sub]);
   for(const roomId of current.rooms)await db.query('insert into timetable_schedule_locked_cells(version_id,classroom_id,day_of_week,period,event_id,locked_by) values($1,$2,$3,$4,$5,$6)',[version.id,roomId,day,p,e.id,req.user.sub]);
   for(const g of groups)await db.query('insert into timetable_schedule_locked_cells(version_id,elective_group_id,day_of_week,period,event_id,locked_by) values($1,$2,$3,$4,$5,$6)',[version.id,g.id,day,p,e.id,req.user.sub]);
  }}
  await db.query('commit');res.json({saved:true,eventId:e.id,day,period,locked});
 }catch(error){await db.query('rollback');throw error;}finally{db.release();}
}));
timetableGeneratorRouter.post('/config/versions/:id([0-9a-fA-F-]{36})/publish',safe(async(req,res)=>{
 const db=await pool.connect();try{await db.query('begin');const version=(await db.query('select * from timetable_schedule_versions where id=$1 for update',[req.params.id])).rows[0];if(!version)throw Object.assign(new Error('Timetable version was not found.'),{status:404});await requireDepartment(req,version.department_id,db);if(version.status!=='draft')throw Object.assign(new Error('Only a draft timetable can be published.'),{status:409});
  const {rows:events}=await db.query(`select e.*,m.startTime,m.endTime,m.roomId,su.subject_id,st.faculty_id main_faculty_id from timetable_schedule_events e left join lateral(select metadata->>'startTime' startTime,metadata->>'endTime' endTime,metadata->>'roomId' roomId from timetable_schedule_events where id=e.id) m on true left join semester_subjects su on su.id=e.semester_subject_id left join lateral(select faculty_id from timetable_schedule_event_staff where event_id=e.id and staff_role='main' order by faculty_id limit 1) st on true where e.version_id=$1 order by e.day_of_week,e.period_start`,[version.id]);
  if(!events.length)throw Object.assign(new Error('This draft contains no scheduled events.'),{status:409});
  const sections=await db.query('select distinct academic_section_id from timetable_schedule_event_sections es join timetable_schedule_events e on e.id=es.event_id where e.version_id=$1',[version.id]);
  await db.query("update timetable_schedule_versions set status='out_of_date',updated_at=now() where department_id=$1 and academic_year=$2 and semester_number=$3 and status='published'",[version.department_id,version.academic_year,version.semester_number]);
  await db.query("delete from timetable where generated_version_id in(select id from timetable_schedule_versions where department_id=$1 and academic_year=$2 and semester_number=$3)",[version.department_id,version.academic_year,version.semester_number]);
  const inserted=[];
  for(const event of events){const groups=event.event_type==='elective_block'?await db.query(`select g.semester_subject_id,g.faculty_id,gs.academic_section_id,(select classroom_id from timetable_schedule_elective_group_rooms gr where gr.group_id=g.id order by classroom_id limit 1) classroom_id,ss.subject_id from timetable_schedule_elective_groups g join timetable_schedule_elective_group_sections gs on gs.group_id=g.id join semester_subjects ss on ss.id=g.semester_subject_id where g.event_id=$1`,[event.id]):await db.query(`select es.academic_section_id,e.subject_id,st.faculty_id main_faculty_id,(select classroom_id from timetable_schedule_event_rooms er where er.event_id=e.id order by er.room_role,er.classroom_id limit 1) classroom_id from timetable_schedule_events e join timetable_schedule_event_sections es on es.event_id=e.id left join timetable_schedule_event_staff st on st.event_id=e.id and st.staff_role='main' where e.id=$1`,[event.id]);
   for(const item of groups.rows){const subjectId=item.subject_id||event.subject_id,facultyId=item.faculty_id||event.main_faculty_id,roomId=item.classroom_id||event.roomid;if(!subjectId||!facultyId||!roomId||!event.starttime||!event.endtime)continue;const r=await db.query(`insert into timetable(subject_id,faculty_id,classroom_id,academic_section_id,day_of_week,start_time,end_time,academic_year,entry_type,status,generated_version_id,published_at,published_by) values($1,$2,$3,$4,$5,$6::time,$7::time,$8,$9,'published',$10,now(),$11) returning id`,[subjectId,facultyId,roomId,item.academic_section_id,event.day_of_week,event.starttime,event.endtime,version.academic_year,event.entry_type==='lab'?'lab':'class',version.id,req.user.sub]);inserted.push(r.rows[0].id);}
  }
  await db.query("update timetable_schedule_versions set status='published',published_by=$2,published_at=now(),updated_at=now() where id=$1",[version.id,req.user.sub]);
  await db.query("update room_allotments set timetable_version_id=$1,status='out_of_date',updated_at=now() where status='published' and section_ids && $2::uuid[]",[version.id,sections.rows.map(x=>x.academic_section_id)]);
  const recipients=await db.query(`select distinct u.id from users u join students s on s.user_id=u.id where s.academic_section_id=any($1::uuid[]) union select distinct u.id from timetable_schedule_event_staff es join faculty f on f.id=es.faculty_id join users u on u.id=f.user_id join timetable_schedule_events e on e.id=es.event_id where e.version_id=$2`,[sections.rows.map(x=>x.academic_section_id),version.id]);for(const recipient of recipients.rows)await db.query("insert into notifications(user_id,title,body,type,link) values($1,'New timetable published',$2,'academic',$3)",[recipient.id,`A timetable for Semester ${version.semester_number} is now published.`,`/timetable`]);
  await db.query('commit');res.json({published:true,versionId:version.id,compatibilityRows:inserted.length});
 }catch(error){await db.query('rollback');throw error;}finally{db.release();}
}));

// Saved solver runs remain reviewable even before a schedule is converted into
// the portal's publishable per-section timetable rows.

timetableGeneratorRouter.post('/check',(req,res)=>{const result=prepare(req.body);res.status(result.reasons.length?422:200).json(result);});
timetableGeneratorRouter.post('/save-check',(req,res)=>{const reasons=verifyTimetable(req.body.input,req.body.slots);res.status(reasons.length?422:200).json({reasons});});
timetableGeneratorRouter.post('/generate',async(req,res)=>{
 const prepared=prepare(req.body);if(prepared.reasons.length)return res.status(422).json(prepared);
 if(activeSolvers>=2)return res.status(429).json({message:'Two timetable searches are already running. Please try again shortly.'});
 activeSolvers++;
 try{const result=await solve(prepared.input,req.body.solver);res.status(result.reasons.length?422:200).json({...result,input:prepared.input});}finally{activeSolvers--;}
});
timetableGeneratorRouter.post('/save',async(req,res)=>{
 const {input,slots,name}=req.body;
 const reasons=[...validateBatch(input),...verifyTimetable(input,slots)];
 if(reasons.length) return res.status(422).json({message:reasons.join(' '),reasons});
 if(typeof name!=='string'||!name.trim()||name.length>200) return res.status(400).json({message:'Enter a draft name of at most 200 characters.'});
 const client=await pool.connect();
 try {
  await client.query('BEGIN');
  const {rows}=await client.query('INSERT INTO timetable_versions(name,input) VALUES($1,$2) RETURNING *',[name.trim(),input]);
  const id=rows[0].id;
  for(const slot of slots) for(let p=slot.period;p<slot.period+slot.span_len;p++) {
   await client.query('INSERT INTO timetable_slots(version_id,section,day,period,subject,teachers,room,kind,span_start,span_len) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,slot.section,slot.day,p,slot.subject,slot.teachers,slot.rooms,slot.kind,slot.period,slot.span_len]);
  }
  for(let d=0;d<6;d++){
   const honours=input.honours;
   for(const [kind,resources] of [['teacher',[honours.teachers[honours.days[d]]]],['room',honours.rooms||[]]])for(const resource of resources)await client.query('INSERT INTO timetable_generator_resources VALUES($1,$2,$3,$4,$5)',[id,d,7,kind,resource]);
  }
  await client.query('COMMIT');res.status(201).json({version:rows[0]});
 } catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();}
});
timetableGeneratorRouter.get('/:id([0-9a-fA-F-]{36})',async(req,res)=>{
 const {rows}=await pool.query('SELECT * FROM timetable_versions WHERE id=$1',[req.params.id]);
 if(!rows.length) return res.status(404).json({message:'Timetable version not found.'});
 const slots=await pool.query('SELECT section,day,period,subject,teachers,room AS rooms,kind,span_len FROM timetable_slots WHERE version_id=$1 AND period=span_start ORDER BY day,period',[req.params.id]);
 res.json({version:rows[0],slots:slots.rows});
});
timetableGeneratorRouter.post('/:id([0-9a-fA-F-]{36})/publish',async(req,res)=>{
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const {rows}=await client.query('SELECT * FROM timetable_versions WHERE id=$1 FOR UPDATE',[req.params.id]);
  if(!rows.length){await client.query('ROLLBACK');return res.status(404).json({message:'Timetable version not found.'});}
  const {rows:expanded}=await client.query('SELECT * FROM timetable_slots WHERE version_id=$1 ORDER BY day,period',[req.params.id]);
  const slots=expanded.filter(s=>s.period===s.span_start).map(s=>({...s,rooms:s.room}));
  const reasons=[...validateBatch(rows[0].input),...verifyTimetable(rows[0].input,slots)];
  for(const slot of slots)for(let p=slot.period;p<slot.period+slot.span_len;p++)if(!expanded.some(s=>s.section===slot.section&&s.day===slot.day&&s.period===p&&s.span_start===slot.period&&s.span_len===slot.span_len&&s.subject===slot.subject&&JSON.stringify(s.teachers)===JSON.stringify(slot.teachers)&&JSON.stringify(s.room)===JSON.stringify(slot.rooms)))reasons.push('Stored lab occupancy is incomplete or inconsistent. Save a new draft.');
  if(expanded.length!==144)reasons.push('Published timetable must have exactly 144 teaching-period rows.');
  if(reasons.length){await client.query('ROLLBACK');return res.status(422).json({message:reasons.join(' '),reasons});}
  const result=await client.query("UPDATE timetable_versions SET status='published' WHERE id=$1 RETURNING *",[req.params.id]);
  await client.query('COMMIT');res.json({version:result.rows[0]});
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
});
