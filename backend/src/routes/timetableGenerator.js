import { Router } from '../utils/router.js';
import { requireAuth, allowRoles } from '../middleware/auth.js';
import { pool } from '../config/db.js';
import { checkInput, verifyTimetable } from '../services/timetableSolver.js';
import { parseConfiguration, validateBatch, assignFaculty } from '../../../shared/timetableConfiguration.js';
import { Worker } from 'node:worker_threads';
import { requireDepartment } from '../services/academicAccess.js';
import { env } from '../config/env.js';
import { reserveScheduleVersion } from '../services/timetableReservations.js';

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
  const databaseMessage=['42P01','42703','42P10'].includes(error.code)
   ?'The timetable database schema is missing a required migration. From the backend folder run "npm run db:migrate:production", then restart the backend and retry.'
   :error.code==='23505'
    ?'The timetable could not be saved because a duplicate event or resource slot already exists. Refresh the setup and generate again.'
    :error.code==='23503'
     ?'The timetable references a teacher, room, section, or subject that has changed. Refresh the HOD submission and setup, then retry.'
     :null;
  const fallback=error.status&&error.status<500?error.message:error.code?`Timetable setup failed with database/service code ${error.code}. Check the backend terminal for the underlying error.`:'Timetable setup could not be loaded or saved. Please retry.';
  res.status(error.status&&error.status<500?error.status:error.status===503?503:error.code==='23505'?409:500).json({message:error.safeMessage||databaseMessage||fallback});
 }
};

timetableGeneratorRouter.get('/availability',safe(async(req,res)=>{
 const {batch,year,teacherIds,sectionIds,departmentId}=req.query;
 await requireDepartment(req,departmentId);
 const ids=String(teacherIds||'').split(',').map(x=>x.trim()).filter(Boolean),sections=String(sectionIds||'').split(',').map(x=>x.trim()).filter(Boolean),yearNumber=Number(year);
 if(!batch||!Number.isInteger(yearNumber)||yearNumber<1||yearNumber>4||!ids.length)throw Object.assign(new Error('Choose a batch, year, and at least one teacher.'),{status:400});
 const [used,teachers]=await Promise.all([
  pool.query(`select r.teacher_id,r.batch,r.year,r.semester,r.section,s.section_name,r.day,r.period,su.name subject_name
   from timetable_reservations r left join academic_sections s on s.id=r.section_id left join subjects su on su.id=r.subject_id
   where r.status='published' and r.teacher_id=any($1::uuid[]) and s.department_id=$2 and (cardinality($3::uuid[])=0 or r.section_id<>all($3::uuid[])) order by r.day,r.period`,[ids,departmentId,sections]),
  pool.query(`select f.id teacher_id,u.full_name,coalesce(max((ta.availability->>'maxPerWeek')::int),24) total_periods from faculty f join users u on u.id=f.user_id left join teacher_availability ta on ta.faculty_id=f.id where f.id=any($1::uuid[]) and f.department_id=$2 group by f.id,u.full_name`,[ids,departmentId])
 ]);
 const byId=new Map(teachers.rows.map(t=>[t.teacher_id,{...t,used:[],periodsUsed:0}]));
 for(const row of used.rows){const t=byId.get(row.teacher_id);if(t){t.used.push({batch:row.batch,year:row.year,semester:row.semester,section:row.section_name||row.section,day:row.day,period:row.period,subject:row.subject_name});t.periodsUsed++;}}
 res.json({batch,year:yearNumber,teachers:[...byId.values()].map(t=>({...t,freePeriods:Math.max(0,Number(t.total_periods)-t.periodsUsed)}))});
}));
export const solverRequestState={request:async (url,payload)=>fetch(`${url.replace(/\/$/,'')}/solve`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(90000)})};
export async function callTimetableSolver(url,payload){
 return solverRequestState.request(url,payload);
}

// Load only the HOD handoff explicitly selected by the coordinator. The
// handoff is read-only here; availability and timetable rules belong to the
// coordinator and are stored separately for the selected semester.
timetableGeneratorRouter.get('/config',safe(async(req,res)=>{
 const {departmentId,submissionId,semester,year:requestedYear}=req.query;
 await requireDepartment(req,departmentId);
 const sem=Number(semester);
 if(!submissionId||!Number.isInteger(sem)||sem<1||sem>2)throw Object.assign(new Error('Choose a HOD submission and Semester 1 or 2.'),{status:400});
 const handoff=(await pool.query(`select s.id,s.structure_id,s.department_id,s.version,s.snapshot,s.note,s.submitted_at,st.program,st.regulation
  from hod_assignment_submissions s join syllabus_structures st on st.id=s.structure_id where s.id=$1 and s.department_id=$2`,[submissionId,departmentId])).rows[0];
 if(!handoff)throw Object.assign(new Error('The selected HOD submission was not found for this department.'),{status:404});
 const snapshot=handoff.snapshot;
 const yearTerms=Array.from({length:4},(_,i)=>{
  const year=i+1,termSemester=(year-1)*2+sem;
  const term=(snapshot.semesters||[]).find(x=>Number(x.year)===year&&Number(x.semester)===termSemester)
   ||(snapshot.years||[]).find(x=>Number(x.year)===year)?.semesters?.find(x=>Number(x.semester)===termSemester);
  return {year,semester:termSemester,term};
 });
 const rows=yearTerms.map(({year,semester:termSemester,term})=>{
  const subjects=(term?.subjects||[]).map(s=>({...s,year,semester:termSemester}));
  const sections=[...new Map(subjects.flatMap(s=>s.sections||[]).filter(s=>s.sectionId).map(s=>[s.sectionId,s])).values()];
  const missingSections=[...new Set(subjects.flatMap(s=>(s.sections||[]).filter(x=>x.sectionId&&(!x.facultyId||!x.confirmed)).map(x=>x.sectionName||x.sectionId)))];
  const batches=[...new Set(sections.map(x=>x.academicYear).filter(Boolean))];
  const batch=batches.join(', ')||'Batch not listed';
  const teachers=new Set(subjects.flatMap(s=>(s.sections||[]).map(x=>x.facultyId).filter(Boolean)));
  const electiveGroups=new Set(subjects.filter(s=>s.type==='elective').map(s=>s.electiveBlockKey||s.id));
  const status=!subjects.length||!sections.length||missingSections.length?'Missing':'Done';
  const message=!subjects.length?'No subjects in this HOD submission for this semester.':!sections.length?'No sections are listed for this year.':missingSections.length?`Year ${['I','II','III','IV'][year-1]}: ${missingSections.length} section${missingSections.length===1?'':'s'} have no confirmed teacher.`:'All sections have confirmed teachers.';
  return {year,semester:termSemester,batch,academicYear:batches[0]||'',sectionCount:sections.length,subjectCount:subjects.length,assignedSectionCount:Math.max(0,sections.length-missingSections.length),missingSectionCount:missingSections.length,electiveGroupCount:electiveGroups.size,teacherCount:teachers.size,status,message,subjects};
 });
 const selectedYear=Number(requestedYear||3);
 if(!Number.isInteger(selectedYear)||selectedYear<1||selectedYear>4)throw Object.assign(new Error('Choose Year I, II, III, or IV.'),{status:400});
 const academicYear=rows.find(x=>x.year===selectedYear)?.academicYear||[...new Set(rows.flatMap(x=>x.subjects.flatMap(s=>s.sections||[]).map(x=>x.academicYear)).filter(Boolean))].sort()[0]||'';
 const settingResults=await Promise.all(rows.map(y=>pool.query('select settings from generation_settings where department_id=$1 and academic_year=$2 and semester_number=$3 and year_number=$4',[departmentId,y.academicYear||academicYear,y.semester,y.year])));
 const settings=Object.fromEntries(settingResults.flatMap((r,i)=>r.rows.length?[[rows[i].year,r.rows[0].settings]]:[]));
 const [ruleResult,teacherRows,roomRows,venueRows]=await Promise.all([
  pool.query('select rules from generation_rules where department_id=$1 and academic_year=$2 and semester_number=$3',[departmentId,academicYear,sem]),
  pool.query(`select distinct f.id faculty_id,u.full_name,coalesce(to_jsonb(f)->>'designation','Faculty') designation from faculty f join users u on u.id=f.user_id where f.department_id=$1 and u.active order by u.full_name`,[departmentId]),
  pool.query(`select p.year_number,array_agg(c.id order by c.room_code) room_ids,array_agg(c.room_code order by c.room_code) room_codes from room_year_pools p join classrooms c on c.id=p.classroom_id where c.active and not c.is_test and c.room_type='classroom' group by p.year_number`),
  pool.query(`select v.id,v.venue_name,v.year_numbers,v.active,coalesce(array_agg(c.room_code order by c.room_code) filter(where c.id is not null),array[]::text[]) room_codes from lab_venues v left join lab_venue_rooms vr on vr.venue_id=v.id left join classrooms c on c.id=vr.classroom_id where v.active group by v.id order by v.venue_name`)
 ]);
 const availability=teacherRows.rows.length?await pool.query('select distinct on(faculty_id) faculty_id,availability from teacher_availability where department_id=$1 and faculty_id=any($2::uuid[]) order by faculty_id,updated_at desc',[departmentId,teacherRows.rows.map(t=>t.faculty_id)]):{rows:[]};
 const roomPools=Object.fromEntries(roomRows.rows.map(x=>[x.year_number,{count:x.room_ids.length,ids:x.room_ids,codes:x.room_codes}]));
 const labVenues=venueRows.rows.map(v=>({...v,roomCount:v.room_codes.length}));
 const labYears=new Set(rows.filter(y=>y.subjects.some(s=>s.type==='lab')).map(y=>y.year));
 const resourceIssues=rows.filter(y=>{const venues=labVenues.filter(v=>v.year_numbers.includes(y.year)).length;const roomCount=roomPools[y.year]?.count||0;const roomsNeeded=Math.max(0,y.sectionCount-venues);return(y.sectionCount&&(!roomCount||roomCount<roomsNeeded))||(labYears.has(y.year)&&!venues)||(labYears.has(y.year)&&teacherRows.rows.length<2);});
 res.json({handoff:{id:handoff.id,structureId:handoff.structure_id,departmentId:handoff.department_id,version:handoff.version,submittedAt:handoff.submitted_at,program:handoff.program,regulation:handoff.regulation,note:handoff.note},departmentId,academicYear,semester:sem,years:rows.map(y=>({year:y.year,semesters:[{semester:y.semester,subjects:y.subjects}],...y})),yearSummaries:rows,subjects:rows.flatMap(y=>y.subjects),teachers:teacherRows.rows.map(t=>({...t,availability:availability.rows.find(a=>a.faculty_id===t.faculty_id)?.availability||{preset:'any',days:[1,2,3,4,5,6],maxPerDay:6,maxPerWeek:24,firstPeriodLimit:20}})),secondPersons:{count:teacherRows.rows.length,candidates:teacherRows.rows.map(t=>({id:t.faculty_id,name:t.full_name}))},settings,rules:ruleResult.rows[0]?.rules||{firstPeriodLimit:20,preferences:{spreadFirstPeriods:'low',noRepeat:'low',avoidGaps:'low',maxConsecutive:'low',fewerRoomChanges:'low',stability:'low'}},roomPools,labVenues,resourceIssues});
}));

timetableGeneratorRouter.put('/config',safe(async(req,res)=>{
 const {departmentId,academicYear,yearAcademicYears={},semester,yearSemesters={},settings,teacherAvailability={},rules={}}=req.body||{};
 await requireDepartment(req,departmentId);
 const sem=Number(semester);
 if(typeof academicYear!=='string'||!academicYear.trim()||academicYear.length>40||!Number.isInteger(sem)||sem<1||sem>2||!settings||typeof settings!=='object'||Array.isArray(settings))throw Object.assign(new Error('Provide a department, academic year, Semester 1 or 2, and year settings.'),{status:400});
 const client=await pool.connect();
 try {
  await client.query('BEGIN');
  for(const [key,value] of Object.entries(settings)){
   const year=Number(key);
   if(!Number.isInteger(year)||year<1||year>4||!value||typeof value!=='object'||!Array.isArray(value.days)||!Number.isInteger(Number(value.periodsPerDay))||Number(value.periodsPerDay)<1||Number(value.periodsPerDay)>12)throw Object.assign(new Error('Each year needs working days and a valid periods-per-day value.'),{status:400});
   const yearSemester=Number(yearSemesters[key]??((year-1)*2+sem));
   if(yearSemester!==((year-1)*2+sem))throw Object.assign(new Error('The selected year and academic semester do not match.'),{status:400});
   await client.query(`insert into generation_settings(department_id,academic_year,semester_number,year_number,settings,updated_by)
    values($1,$2,$3,$4,$5::jsonb,$6) on conflict(department_id,academic_year,semester_number,year_number)
    do update set settings=excluded.settings,updated_by=excluded.updated_by,updated_at=now()`,[departmentId,String(yearAcademicYears[key]||academicYear).trim(),yearSemester,year,JSON.stringify(value),req.user.sub]);
  }
  for(const [facultyId,value] of Object.entries(teacherAvailability)){
   if(!value||typeof value!=='object'||!Array.isArray(value.days)||!Number.isInteger(Number(value.maxPerDay))||!Number.isInteger(Number(value.maxPerWeek))||!Number.isInteger(Number(value.firstPeriodLimit))||Number(value.firstPeriodLimit)<0||Number(value.firstPeriodLimit)>6)throw Object.assign(new Error('Teacher availability values are incomplete. First-period allowance must be between 0 and 6 per week.'),{status:400});
   const exists=await client.query('select 1 from faculty where id=$1 and department_id=$2',[facultyId,departmentId]);
   if(!exists.rowCount)throw Object.assign(new Error('A selected teacher is outside this department.'),{status:403});
   await client.query(`insert into teacher_availability(department_id,academic_year,semester_number,faculty_id,availability,updated_by)
    values($1,$2,$3,$4,$5::jsonb,$6) on conflict(department_id,academic_year,semester_number,faculty_id)
    do update set availability=excluded.availability,updated_by=excluded.updated_by,updated_at=now()`,[departmentId,academicYear.trim(),sem,facultyId,JSON.stringify(value),req.user.sub]);
  }
  const savedRules={...rules,firstPeriodLimit:6};
  await client.query(`insert into generation_rules(department_id,academic_year,semester_number,rules,updated_by)
   values($1,$2,$3,$4::jsonb,$5) on conflict(department_id,academic_year,semester_number)
    do update set rules=excluded.rules,updated_by=excluded.updated_by,updated_at=now()`,[departmentId,academicYear.trim(),sem,JSON.stringify(savedRules),req.user.sub]);
  await client.query('COMMIT');res.json({saved:true});
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}));

timetableGeneratorRouter.post('/config/generate',safe(async(req,res)=>{
 const {departmentId,submissionId,semester,selectedYears:requestedYears,previous=[]}=req.body||{};
 await requireDepartment(req,departmentId);
 const sem=Number(semester);
 if(!submissionId||!Number.isInteger(sem)||sem<1||sem>2)throw Object.assign(new Error('Choose a HOD submission and Semester 1 or 2.'),{status:400});
 if(!env.timetableSolverUrl)throw Object.assign(new Error('The timetable solver is not connected yet. Save the setup and ask the administrator to connect the solver service.'),{status:503,safeMessage:'The timetable solver is not connected yet. Save the setup and ask the administrator to connect the solver service.'});
 const handoff=(await pool.query(`select s.id,s.structure_id,s.department_id,s.snapshot,s.note,st.status from hod_assignment_submissions s join syllabus_structures st on st.id=s.structure_id where s.id=$1 and s.department_id=$2`,[submissionId,departmentId])).rows[0];
 if(!handoff)throw Object.assign(new Error('The selected HOD submission was not found for this department.'),{status:404});
 const snapshot=handoff.snapshot;
 const availableYears=Array.from({length:4},(_,i)=>{const year=i+1,yearSemester=(year-1)*2+sem;const term=(snapshot.semesters||[]).find(x=>Number(x.year)===year&&Number(x.semester)===yearSemester)||(snapshot.years||[]).find(x=>Number(x.year)===year)?.semesters?.find(x=>Number(x.semester)===yearSemester);return {year,semester:yearSemester,term};});
 const yearSelection=requestedYears===undefined?availableYears.map(x=>x.year):requestedYears;
 if(!Array.isArray(yearSelection)||!yearSelection.length||yearSelection.some(y=>!Number.isInteger(Number(y))||Number(y)<1||Number(y)>4))throw Object.assign(new Error('Select at least one valid year for timetable generation.'),{status:400});
 const selectedYears=availableYears.filter(x=>yearSelection.map(Number).includes(x.year));
 const yearSummaries=selectedYears.map(({year,semester:yearSemester,term})=>({year,semester:yearSemester,academicYear:[...new Set((term?.subjects||[]).flatMap(s=>(s.sections||[]).map(x=>x.academicYear)).filter(Boolean))].sort()[0]||'',subjects:(term?.subjects||[]).map(s=>({...s,year,semester:yearSemester}))}));
 const subjects=yearSummaries.flatMap(y=>y.subjects);
 const missingAssignments=yearSummaries.flatMap(y=>{const missing=[...new Set(y.subjects.flatMap(s=>(s.sections||[]).filter(x=>x.sectionId&&(!x.facultyId||!x.confirmed)).map(x=>x.sectionName||x.sectionId)))];return !y.subjects.length||!y.subjects.some(s=>(s.sections||[]).length)?[`Year ${y.year} has no subjects or sections in this HOD submission.`]:missing.length?[`Year ${y.year} has ${missing.length} section(s) without a confirmed teacher.`]:[];});
 if(missingAssignments.length)throw Object.assign(new Error(missingAssignments.join(' ')),{status:409});
 if(!subjects.length)throw Object.assign(new Error('The selected HOD submission has no subjects for this semester.'),{status:409});
 const academicYears=[...new Set(subjects.flatMap(s=>(s.sections||[]).map(x=>x.academicYear)).filter(Boolean))].sort();
 const academicYear=academicYears[0]||'';
 const [yearSettingResults,availabilityRows,ruleRow,facultyRows,venueRows,roomPoolRows,venueRoomRows,subjectMetaRows]=await Promise.all([
  Promise.all(yearSummaries.map(y=>pool.query('select year_number,settings from generation_settings where department_id=$1 and academic_year=$2 and semester_number=$3 and year_number=$4',[departmentId,y.academicYear||academicYear,y.semester,y.year]))),
  pool.query('select distinct on(faculty_id) faculty_id,availability from teacher_availability where department_id=$1 order by faculty_id,updated_at desc',[departmentId]),
  pool.query('select rules from generation_rules where department_id=$1 and academic_year=$2 and semester_number=$3',[departmentId,academicYear,sem]),
  pool.query(`select f.id,f.department_id,u.full_name from faculty f join users u on u.id=f.user_id where f.department_id=$1 and u.active`,[departmentId]),
  pool.query('select id,year_numbers,active from lab_venues where active order by venue_name'),
  pool.query(`select p.year_number,p.classroom_id,c.room_code from room_year_pools p join classrooms c on c.id=p.classroom_id where c.active and not c.is_test and c.room_type='classroom' order by p.year_number,c.room_code`),
  pool.query(`select venue_id,classroom_id from lab_venue_rooms order by venue_id,classroom_id`),
  pool.query('select id,subject_id,elective_block_key from semester_subjects where structure_id=$1 and semester=any($2::int[])',[handoff.structure_id,selectedYears.map(y=>y.semester)])
 ]);
 const yearSettings=Object.fromEntries(yearSettingResults.flatMap(r=>r.rows.map(x=>[Number(x.year_number),x.settings])));
 const requiredYears=yearSummaries.map(y=>y.year);
 const missingYears=requiredYears.filter(y=>!yearSettings[y]);
 if(missingYears.length)throw Object.assign(new Error(`Save working hours for Year ${missingYears.join(', Year ')} before generating.`),{status:409});
 const yearInfo=Object.fromEntries(yearSummaries.map(y=>[y.year,yearSettings[y.year]]));
 const classMap=new Map();
 for(const subject of subjects)for(const section of subject.sections||[])if(section.sectionId){const year=Number(subject.year);classMap.set(section.sectionId,{id:section.sectionId,year,name:section.sectionName,days:yearInfo[year]?.days||[1,2,3,4,5,6],periodsPerDay:Number(yearInfo[year]?.periodsPerDay||6),lunchAfter:Number(yearInfo[year]?.lunchAfter||3)});}
 const availabilityById=new Map(availabilityRows.rows.map(x=>[x.faculty_id,x.availability]));
 const facultyById=new Map(facultyRows.rows.map(x=>[x.id,x]));
 const tasks=[];
 for(const subject of subjects){
  const kind=subject.type==='lab'?'lab':'theory',span=kind==='lab'?3:1;
  const hours=subject.type==='theory'||subject.type==='elective'?4:Number(subject.periodsPerWeek||0);
  if(kind==='lab'&&hours%3)throw Object.assign(new Error(`${subject.code}: lab periods must be a multiple of three.`),{status:409});
  const occurrenceCount=subject.type==='honours'?(yearInfo[Number(subject.year)]?.days||[1,2,3,4,5,6]).length:hours/span,aligned=['elective','honours'].includes(subject.type);
  for(let occurrence=0;occurrence<occurrenceCount;occurrence++){
   const groups=new Map();
   for(const section of subject.sections||[]){if(!section.confirmed||!section.facultyId)continue;const key=['honours','elective'].includes(subject.type)?section.facultyId:`${section.sectionId}|${section.facultyId}`;if(!groups.has(key))groups.set(key,{teacherId:section.facultyId,classIds:[]});groups.get(key).classIds.push(section.sectionId);}
   for(const group of groups.values()){
    const id=`${subject.id}:${occurrence}:${group.classIds.slice().sort().join(',')}`;
    const metaSubject=subjectMetaRows.rows.find(x=>x.id===subject.id);const blockKey=subject.type==='elective'?(subject.electiveBlockKey||metaSubject?.elective_block_key||`year-${subject.year}-semester-${subject.semester}-electives`):null;
    // A small deterministic set of assistant candidates keeps CP-SAT's lab
    // assignment model bounded while still allowing the solver to avoid clashes.
    const secondPersonCandidates=facultyRows.rows.map(f=>f.id).filter(fid=>fid!==group.teacherId).slice(0,3);
    const event={key:id,alignmentKey:subject.type==='honours'?`honours:${subject.year}:${occurrence}`:blockKey?`elective:${blockKey}:${occurrence}`:'',classIds:group.classIds,subjectId:subject.id,subjectName:subject.name||subject.subjectName||subject.code,subjectCode:subject.code,teacherIds:[group.teacherId],secondPersonOptions:kind==='lab'?secondPersonCandidates:[],periodCount:span,type:subject.type==='honours'?'honours':blockKey?'elective':kind,electiveBlockKey:blockKey,roomIds:kind==='lab'?undefined:roomPoolRows.rows.filter(x=>x.year_number===Number(subject.year)).map(x=>x.classroom_id)};
    const classYear=classMap.get(group.classIds[0])?.year;
    if(subject.type==='honours'){
     event.fixedPeriod=Number(yearInfo[classYear]?.periodsPerDay)||6;
     const honorDays=classMap.get(group.classIds[0])?.days||[];
     if(honorDays[occurrence])event.fixedDay=honorDays[occurrence];
    }
    tasks.push(event);
   }
  }
 }
 for(const section of classMap.values())for(const activity of ['library','counselling'])tasks.push({
  key:`${section.id}:${activity}`,classIds:[section.id],subjectId:null,subjectName:activity==='library'?'Library':'Counselling',
  teacherIds:[],secondPersonOptions:[],periodCount:1,type:activity,roomIds:[]
 });
 const teacherIds=new Set(tasks.flatMap(t=>t.teacherIds.concat(t.secondPersonOptions||[])));
 const targetSectionIds=[...classMap.keys()];
 const blockedRows=await pool.query(`select r.teacher_id "teacherId",r.room_id "roomId",r.section_id "sectionId",r.day,r.period,r.lab_group "labGroup",r.batch,r.year,r.section
  from timetable_reservations r join academic_sections s on s.id=r.section_id
  where r.status='published' and s.department_id=$1 and r.section_id<>all($2::uuid[])
   and (r.teacher_id=any($3::uuid[]) or r.room_id=any($4::uuid[]) or r.section_id=any($2::uuid[]))`,[departmentId,targetSectionIds,[...teacherIds],[...new Set([...roomPoolRows.rows.map(x=>x.classroom_id),...venueRoomRows.rows.map(x=>x.classroom_id)])]]);
 const globalFirstLimit=6;
 const teachers=[...teacherIds].map(id=>{const av=availabilityById.get(id)||{};const configuredFirstLimit=Number(av.firstPeriodLimit??1);return {id,name:facultyById.get(id)?.full_name||'Faculty',preset:av.preset||'any',days:av.days||[1,2,3,4,5,6],availableSlots:av.customSlots||undefined,maxPerDay:Number(av.maxPerDay??6),maxPerWeek:Number(av.maxPerWeek??24),firstPeriodLimit:Math.min(configuredFirstLimit>=20?1:Math.max(0,configuredFirstLimit),globalFirstLimit),unavailableSlots:av.unavailableSlots||[]};});
 const weightKeys={spreadFirstPeriods:'firstPeriodFairness',noRepeat:'sameSubjectPerDay',avoidGaps:'teacherGaps',maxConsecutive:'maxConsecutive',stability:'stability'};
 const periodList=[...new Set([...classMap.values()].flatMap(c=>Array.from({length:c.periodsPerDay},(_,i)=>`${c.year}:${i+1}`)))].map(key=>{const [year,period]=key.split(':').map(Number),settings=yearInfo[year]||{};return {year,period,start:periodClock(settings,period),end:periodEndClock(settings,period,1)};});
 const electiveBlocks=[...new Set(tasks.map(t=>t.electiveBlockKey).filter(Boolean))].map(key=>({key,groups:tasks.filter(t=>t.electiveBlockKey===key).map(t=>({taskKey:t.key,subjectId:t.subjectId,classIds:t.classIds,teacherId:t.teacherIds[0],roomIds:t.roomIds}))}));
 const payload={selection:{submissionId:handoff.id,semester:sem},years:[...new Set([...classMap.values()].map(c=>c.year))].map(year=>({year,settings:yearInfo[year]})),periods:periodList,classes:[...classMap.values()],tasks,teachers,rooms:roomPoolRows.rows.map(x=>({id:x.classroom_id,year:x.year_number,active:true})),secondPersons:teachers.map(t=>({id:t.id})),labVenues:venueRows.rows.map(v=>({id:v.id,years:v.year_numbers,active:v.active,roomIds:venueRoomRows.rows.filter(r=>r.venue_id===v.id).map(r=>r.classroom_id)})),electiveBlocks,lockedCells:[],blockedSlots:blockedRows.rows,fixedEvents:[],previous:Array.isArray(previous)?previous:[],weights:Object.fromEntries(Object.entries(ruleRow.rows[0]?.rules?.preferences||{}).map(([k,v])=>[weightKeys[k]||k,v==='High'?5:v==='Medium'?3:1])),timeLimitSeconds:20,randomSeed:42};
 if(req.body?.previousVersionId){
  const prior=(await pool.query(`select id,solver_input,solver_result,department_id,academic_year,semester_number,structure_id,handoff_submission_id from timetable_schedule_versions where id=$1`,[req.body.previousVersionId])).rows[0];
  if(!prior||prior.department_id!==departmentId||prior.academic_year!==academicYear||Number(prior.semester_number)!==sem||prior.structure_id!==handoff.structure_id||prior.handoff_submission_id!==handoff.id)throw Object.assign(new Error('Choose a previous timetable from the selected HOD submission and semester.'),{status:400});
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
   values($1,$2,$3,$4,$5,$6,'draft',$7::jsonb,$8::jsonb,$9::jsonb,$10) returning id`,[departmentId,academicYear,sem,handoff.structure_id,handoff.id,versionNumber,JSON.stringify({years:yearInfo,semester:sem}),JSON.stringify(payload),JSON.stringify(result),req.user.sub])).rows[0];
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
 const fixed=['honours','library','counselling'].includes(event.type);
 const entryType=event.type==='lab'?'lab':event.type==='library'||event.type==='counselling'?event.type:'class';
 const row=(await db.query(`insert into timetable_schedule_events(version_id,event_key,event_type,semester_subject_id,subject_id,title,day_of_week,period_start,period_end,entry_type,lab_venue_id,metadata)
  values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) returning id`,[versionId,event.key,fixed?'fixed':'class',meta?.id,meta?.subject_id,title,event.day,event.period,event.period+event.periodCount-1,entryType,event.labVenueId,JSON.stringify({startTime:periodClock(settings,event.period),endTime:periodEndClock(settings,event.period,event.periodCount),roomId:event.roomId||null,periodCount:event.periodCount})])).rows[0];
 for(const sectionId of event.classIds||[])await db.query('insert into timetable_schedule_event_sections(event_id,academic_section_id) values($1,$2) on conflict do nothing',[row.id,sectionId]);
 for(let i=0;i<(event.teacherIds||[]).length;i++)await db.query('insert into timetable_schedule_event_staff(event_id,faculty_id,staff_role) values($1,$2,$3) on conflict do nothing',[row.id,event.teacherIds[i],i?'assistant':'main']);
 for(const id of event.secondPersonIds||[])await db.query("insert into timetable_schedule_event_staff(event_id,faculty_id,staff_role) values($1,$2,'second_person') on conflict do nothing",[row.id,id]);
 if(event.labVenueId){const selected=event.labRoomIds?.length?event.labRoomIds:venueRoomRows.filter(x=>x.venue_id===event.labVenueId).map(x=>x.classroom_id).slice(0,2);for(const roomId of selected)await db.query("insert into timetable_schedule_event_rooms(event_id,classroom_id,room_role) values($1,$2,'lab') on conflict do nothing",[row.id,roomId]);}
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
 const {departmentId,academicYear,semester,submissionId,year}=req.query;await requireDepartment(req,departmentId);const sem=Number(semester),yearNumber=year?Number(year):null;
 if(yearNumber!==null&&(!Number.isInteger(yearNumber)||yearNumber<1||yearNumber>4))throw Object.assign(new Error('Choose Year I, II, III, or IV.'),{status:400});
 const versions=await pool.query(`select v.id,v.version_number,v.status,v.created_at,v.published_at,v.handoff_submission_id,
  array(select distinct x.year_number from timetable_schedule_events e join timetable_schedule_event_sections es on es.event_id=e.id join academic_sections x on x.id=es.academic_section_id where e.version_id=v.id order by x.year_number) years,
  (select count(*)::int from timetable_schedule_events e where e.version_id=v.id) event_count
  from timetable_schedule_versions v where v.department_id=$1 and ($2::text is null or v.academic_year=$2) and v.semester_number=$3
   and ($4::uuid is null or v.handoff_submission_id=$4)
   and ($5::int is null or exists(select 1 from timetable_schedule_events e join timetable_schedule_event_sections es on es.event_id=e.id join academic_sections x on x.id=es.academic_section_id where e.version_id=v.id and x.year_number=$5))
  order by v.version_number desc`,[departmentId,academicYear||null,sem,submissionId||null,yearNumber]);res.json({versions:versions.rows});
}));
timetableGeneratorRouter.get('/config/versions/:id([0-9a-fA-F-]{36})',safe(async(req,res)=>{
 const row=(await pool.query(`select * from timetable_schedule_versions where id=$1`,[req.params.id])).rows[0];if(!row)throw Object.assign(new Error('Timetable version was not found.'),{status:404});await requireDepartment(req,row.department_id);
 const events=await pool.query(`select e.*,coalesce((select json_agg(json_build_object('id',x.id,'name',x.section_name,'year',x.year_number,'semester',x.semester_number) order by x.section_name) from timetable_schedule_event_sections es join academic_sections x on x.id=es.academic_section_id where es.event_id=e.id),'[]'::json) sections,
  coalesce((select json_agg(json_build_object('id',f.id,'name',u.full_name,'role',s.staff_role) order by s.staff_role,u.full_name) from timetable_schedule_event_staff s join faculty f on f.id=s.faculty_id join users u on u.id=f.user_id where s.event_id=e.id),'[]'::json) staff,
  coalesce((select json_agg(json_build_object('id',c.id,'name',c.room_code,'role',r.room_role)) from timetable_schedule_event_rooms r join classrooms c on c.id=r.classroom_id where r.event_id=e.id),'[]'::json) rooms,
  coalesce((select json_agg(json_build_object('id',g.id,'key',g.group_key,'name',coalesce(ss.subject_name,g.group_name),'subjectId',g.semester_subject_id,'facultyId',g.faculty_id,
   'sections',(select coalesce(json_agg(json_build_object('id',x.id,'name',x.section_name)),'[]'::json) from timetable_schedule_elective_group_sections gs join academic_sections x on x.id=gs.academic_section_id where gs.group_id=g.id),
   'rooms',(select coalesce(json_agg(c.room_code),'[]'::json) from timetable_schedule_elective_group_rooms gr join classrooms c on c.id=gr.classroom_id where gr.group_id=g.id),
   'students',(select count(*)::int from timetable_schedule_elective_group_students st where st.group_id=g.id)) order by g.group_name) from timetable_schedule_elective_groups g left join semester_subjects ss on ss.id=g.semester_subject_id where g.event_id=e.id),'[]'::json) elective_groups,
  coalesce(subject_meta.subject_name,e.title) subject_name
  from timetable_schedule_events e left join semester_subjects subject_meta on subject_meta.id=e.semester_subject_id where e.version_id=$1 order by e.day_of_week,e.period_start,e.title`,[row.id]);for(const e of events.rows)e.locked=Boolean((await pool.query('select 1 from timetable_schedule_locked_cells where event_id=$1 limit 1',[e.id])).rowCount);res.json({version:row,events:events.rows});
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
 const db=await pool.connect();try{await db.query('begin');await db.query("select pg_advisory_xact_lock(hashtext('timetable-reservation-publish'))");const version=(await db.query('select * from timetable_schedule_versions where id=$1 for update',[req.params.id])).rows[0];if(!version)throw Object.assign(new Error('Timetable version was not found.'),{status:404});await requireDepartment(req,version.department_id,db);if(version.status!=='draft')throw Object.assign(new Error('Only a draft timetable can be published.'),{status:409});
  const {rows:events}=await db.query(`select e.*,m.startTime,m.endTime,m.roomId,su.subject_id,st.faculty_id main_faculty_id from timetable_schedule_events e left join lateral(select metadata->>'startTime' startTime,metadata->>'endTime' endTime,metadata->>'roomId' roomId from timetable_schedule_events where id=e.id) m on true left join semester_subjects su on su.id=e.semester_subject_id left join lateral(select faculty_id from timetable_schedule_event_staff where event_id=e.id and staff_role='main' order by faculty_id limit 1) st on true where e.version_id=$1 order by e.day_of_week,e.period_start`,[version.id]);
  if(!events.length)throw Object.assign(new Error('This draft contains no scheduled events.'),{status:409});
  const sections=await db.query('select distinct academic_section_id from timetable_schedule_event_sections es join timetable_schedule_events e on e.id=es.event_id where e.version_id=$1',[version.id]);
  await db.query('delete from timetable_reservations where section_id=any($1::uuid[])',[sections.rows.map(x=>x.academic_section_id)]);
  try{await reserveScheduleVersion(db,version);}catch(error){if(error.code==='23505')throw Object.assign(new Error(`This draft conflicts with a published teacher, room, or section slot. Refresh availability and regenerate before publishing. (${error.constraint||'reservation conflict'})`),{status:409});throw error;}
  await db.query(`with affected as (update timetable_schedule_versions v set status='out_of_date',updated_at=now() where v.status='published' and exists(
    select 1 from timetable_schedule_events e join timetable_schedule_event_sections es on es.event_id=e.id
    where e.version_id=v.id and es.academic_section_id=any($1::uuid[])) returning v.id)
   delete from timetable where generated_version_id in(select id from affected)`,[sections.rows.map(x=>x.academic_section_id)]);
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
 return res.status(409).json({message:'This legacy text-only timetable format cannot publish because it has no canonical section, teacher, or room IDs. Open the Academic Coordinator timetable generator and publish a versioned draft instead.'});
 /* Kept below only as historical reference; publishing is disabled so this route
    cannot bypass timetable_reservations. */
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
