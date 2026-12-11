import { Router } from '../utils/router.js';
import { requireAuth, allowRoles } from '../middleware/auth.js';
import { pool } from '../config/db.js';
import { checkInput, verifyTimetable } from '../services/timetableSolver.js';
import { parseConfiguration, validateBatch, assignFaculty } from '../../../shared/timetableConfiguration.js';
import { Worker } from 'node:worker_threads';
import { requireDepartment } from '../services/academicAccess.js';
import { env } from '../config/env.js';
import { reserveScheduleVersion } from '../services/timetableReservations.js';
import {checkGeneratedTimetable} from '../services/timetableScheduleChecker.js';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {labDemandBlocks} from '../../../shared/labSetupRules.js';
import {electiveAlignmentKey} from '../../../shared/timetableAlignment.js';
import {normalizeLabSection} from '../../../shared/labSectionLabels.js';
import {solveTimetableLocally} from '../services/timetableLocalSolver.js';

const normalizeSectionName=value=>normalizeLabSection(value).toLowerCase();
function mapCoordinatorLabCourses(snapshot,labCourseMap,allowedRoomsByCode,sectionByKey,facultyByKey){
 const years=(snapshot.years||[]).map(yearRow=>{
  const semesters=(yearRow.semesters||[]).map(term=>{
   const subjects=(term.subjects||[]).map(subject=>{
    const normalizedCode=String(subject.code||'').trim().toUpperCase();
    const labMap=String(subject.type||'').toLowerCase()==='continuous'?null:labCourseMap.get(`${normalizedCode}:${yearRow.year}:${term.semester}`)
      ||labCourseMap.get(`NAME:${String(subject.name||'').trim().toLowerCase()}:${yearRow.year}:${term.semester}`);
    // An explicit Lab setup assignment is authoritative for timetable generation,
    // even when the HOD sheet's type field still says theory/elective.
    const restricted=Boolean(labMap)||['lab','skill','project','projects_lab'].includes(String(subject.type||'').toLowerCase());
    const sections=(yearRow.sections||[]).flatMap(section=>{
     const dbSection=sectionByKey.get(`${yearRow.year}:${term.semester}:${normalizeSectionName(section.name)}`);if(!dbSection)return[];
     const letter=normalizeSectionName(section.name).toUpperCase();if(restricted&&labMap&&!labMap.sections.has(letter))return[];
     const raw=subject.assignments?.[section.name]||[],facultyIds=[...new Set((Array.isArray(raw)?raw:[raw]).filter(Boolean).map(value=>facultyByKey.get(String(value).toLowerCase())).filter(Boolean))];
     return [{sectionId:dbSection.id,sectionName:section.name,academicYear:dbSection.academic_year,homeRoomId:section.homeRoomId||null,studentCount:Number(section.studentCount)||60,batchSize:Number(section.batchSize)||60,facultyId:facultyIds[0]||null,facultyIds,allowedRoomIds:restricted?(labMap?.sectionRooms?.[letter]||[]):undefined,confirmed:Boolean(facultyIds[0]&&subject.confirmed)}];
    });
    return {...subject,...(labMap?{type:'lab',labBlocksPerWeek:Number(labMap.periodsPerWeek)||1}:{}),...(restricted&&labMap?.periodsPerWeek?{periodsPerWeek:labMap.periodsPerWeek}:{}),allowedRoomIds:restricted?(labMap?.rooms||[]):(allowedRoomsByCode.get(subject.code)||subject.allowedRoomIds||[]),sections};
   });return {...term,subjects};
  });return {...yearRow,semesters};
 });return {...snapshot,years};
}
async function ensureCoordinatorSections(departmentId,snapshot,fallbackAcademicYear){
 const years=snapshot?.years||[];
 const existing=(await pool.query('select id,year_number,semester_number,section_name,academic_year from academic_sections where department_id=$1',[departmentId])).rows;
 const existingKeys=new Set(existing.map(section=>`${section.year_number}:${section.semester_number}:${normalizeSectionName(section.section_name)}`));
 for(const yearData of years){
  const year=Number(yearData.year),sections=yearData.sections||[];
  const semesters=[...new Set((yearData.semesters||[]).map(term=>Number(term.semester)).filter(semester=>semester>=1&&semester<=8))];
  for(const semester of semesters)for(const section of sections){
   const name=String(section.name||section.sectionName||'').trim();
   if(!name)continue;
   const academicYear=String(section.academicYear||fallbackAcademicYear||'').trim();
   if(!academicYear||existingKeys.has(`${year}:${semester}:${normalizeSectionName(name)}`))continue;
   await pool.query(`insert into academic_sections(department_id,year_number,semester_number,section_name,academic_year)
    values($1,$2,$3,$4,$5) on conflict do nothing`,[departmentId,year,semester,name,academicYear]);
   existingKeys.add(`${year}:${semester}:${normalizeSectionName(name)}`);
  }
 }
 return (await pool.query('select id,year_number,semester_number,section_name,academic_year from academic_sections where department_id=$1',[departmentId])).rows;
}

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
  const missingRelation=error.message?.match(/relation "([^"]+)" does not exist/i)?.[1];
  const missingColumn=error.message?.match(/column "([^"]+)" does not exist/i)?.[1];
  const schemaFix='Run the database migrations, then restart the backend.';
  const databaseMessage=error.code==='42P01'
   ?`Required database table ${error.table||missingRelation||'(name unavailable)'} is missing. ${schemaFix}`
   :error.code==='42703'
    ?`Required database column ${error.column||missingColumn||'(name unavailable)'} is missing. ${schemaFix}`
   :error.code==='42P10'
    ?'The timetable setup query is invalid. Refresh the page; if the problem continues, check the backend query error in the server log.'
   :error.code==='23505'
    ?'The timetable could not be saved because a duplicate event or resource slot already exists. Refresh the setup and generate again.'
    :error.code==='23503'
     ?'The timetable references a teacher, room, section, or subject that has changed. Refresh the coordinator assignment sheet and setup, then retry.'
     :error.code==='23514'
      ?'The saved timetable block does not match the database rules. Run the latest production migrations and retry; continuous blocks need the continuous-subjects migration.'
     :null;
  const fallback=error.status&&error.status<500?error.message:error.code?`Timetable setup failed with database/service code ${error.code}. Check the backend terminal for the underlying error.`:'Timetable setup could not be loaded or saved. Please retry.';
  res.status(error.status&&error.status<500?error.status:error.status===503?503:error.code==='23505'?409:500).json({message:error.safeMessage||databaseMessage||fallback});
 }
};

timetableGeneratorRouter.get('/active-semesters',safe(async(req,res)=>{const {departmentId,program='B.Tech',academicYear}=req.query;await requireDepartment(req,departmentId);if(!academicYear)throw Object.assign(new Error('Choose an academic year.'),{status:400});const rows=await pool.query(`select y.year_number,a.semester_number,exists(select 1 from timetable_schedule_versions v where v.department_id=y.department_id and v.academic_year=$3 and v.semester_number between (y.year_number-1)*2+1 and y.year_number*2) has_versions from (select 1 year_number,$1::uuid department_id union all select 2,$1::uuid union all select 3,$1::uuid union all select 4,$1::uuid) y left join timetable_active_semesters a on a.department_id=y.department_id and a.program=$2 and a.academic_year=$3 and a.year_number=y.year_number order by y.year_number`,[departmentId,program,academicYear]);res.json({activeSemesters:Object.fromEntries(rows.rows.map(x=>[x.year_number,x.semester_number])),years:rows.rows});}));
timetableGeneratorRouter.put('/active-semesters',safe(async(req,res)=>{const {departmentId,program='B.Tech',academicYear,activeSemesters}=req.body||{};await requireDepartment(req,departmentId);if(!academicYear||!activeSemesters||typeof activeSemesters!=='object')throw Object.assign(new Error('Provide programme, academic year, and active semester for each year.'),{status:400});const warnings=[];for(const [key,value] of Object.entries(activeSemesters)){const year=Number(key),semester=Number(value);if(!Number.isInteger(year)||year<1||year>4||![year*2-1,year*2].includes(semester))throw Object.assign(new Error(`Year ${year} must use semester ${year*2-1} or ${year*2}.`),{status:400});const existing=await pool.query('select 1 from timetable_schedule_versions where department_id=$1 and academic_year=$2 and semester_number between $3 and $4 limit 1',[departmentId,academicYear,(year-1)*2+1,year*2]);if(existing.rowCount)warnings.push(year);await pool.query(`insert into timetable_active_semesters(department_id,program,academic_year,year_number,semester_number,updated_by) values($1,$2,$3,$4,$5,$6) on conflict(department_id,program,academic_year,year_number) do update set semester_number=excluded.semester_number,updated_by=excluded.updated_by,updated_at=now()`,[departmentId,program,academicYear,year,semester,req.user.sub]);}res.json({saved:true,yearsWithExistingTimetables:warnings});}));

timetableGeneratorRouter.get('/manual-inputs',safe(async(req,res)=>{const {departmentId,academicYear,semester}=req.query;await requireDepartment(req,departmentId);const sem=Number(semester);if(!academicYear||!Number.isInteger(sem)||sem<1||sem>2)throw Object.assign(new Error('Choose an academic year and semester.'),{status:400});const [saved,sections,faculty]=await Promise.all([pool.query('select data,updated_at from timetable_manual_inputs where department_id=$1 and academic_year=$2 and semester_number=$3',[departmentId,academicYear,sem]),pool.query('select id,year_number,semester_number,section_name,academic_year from academic_sections where department_id=$1 and academic_year=$2 order by year_number,section_name',[departmentId,academicYear]),pool.query(`select f.id,f.employee_code,f.short_form,coalesce(to_jsonb(f)->>'full_name',u.full_name) full_name,coalesce(to_jsonb(f)->>'designation','Faculty') designation,d.name department from faculty f left join users u on u.id=f.user_id left join departments d on d.id=f.department_id where f.department_id=$1 and f.active and (f.user_id is null or coalesce(u.active,true)) order by lower(coalesce(to_jsonb(f)->>'full_name',u.full_name))`,[departmentId])]);res.json({data:saved.rows[0]?.data||{},updatedAt:saved.rows[0]?.updated_at||null,sections:sections.rows,faculty:faculty.rows});}));
timetableGeneratorRouter.put('/manual-inputs',safe(async(req,res)=>{const {departmentId,academicYear,semester,data}=req.body||{};await requireDepartment(req,departmentId);const sem=Number(semester);if(!academicYear||String(academicYear).length>40||!Number.isInteger(sem)||sem<1||sem>2||!data||typeof data!=='object'||Array.isArray(data))throw Object.assign(new Error('Provide an academic year, semester, and manual timetable data.'),{status:400});const saved=await pool.query(`insert into timetable_manual_inputs(department_id,academic_year,semester_number,data,created_by) values($1,$2,$3,$4::jsonb,$5) on conflict(department_id,academic_year,semester_number) do update set data=excluded.data,created_by=excluded.created_by,updated_at=now() returning data,updated_at`,[departmentId,academicYear,sem,JSON.stringify(data),req.user.sub]);res.json(saved.rows[0]);}));

timetableGeneratorRouter.get('/availability',safe(async(req,res)=>{
 const {batch,year,teacherIds,sectionIds,departmentId}=req.query;
 await requireDepartment(req,departmentId);
 const ids=String(teacherIds||'').split(',').map(x=>x.trim()).filter(Boolean),sections=String(sectionIds||'').split(',').map(x=>x.trim()).filter(Boolean),yearNumber=Number(year);
 if(!batch||!Number.isInteger(yearNumber)||yearNumber<1||yearNumber>4||!ids.length)throw Object.assign(new Error('Choose a batch, year, and at least one teacher.'),{status:400});
 const [used,teachers]=await Promise.all([
  pool.query(`select r.teacher_id,r.batch,r.year,r.semester,r.section,s.section_name,r.day,r.period,su.name subject_name
   from timetable_reservations r left join academic_sections s on s.id=r.section_id left join subjects su on su.id=r.subject_id
   where r.status='published' and r.teacher_id=any($1::uuid[]) and (cardinality($2::uuid[])=0 or r.section_id<>all($2::uuid[])) order by r.day,r.period`,[ids,sections]),
  pool.query(`select f.id teacher_id,coalesce(to_jsonb(f)->>'full_name',u.full_name) full_name,coalesce(max((ta.availability->>'maxPerWeek')::int),24) total_periods from faculty f left join users u on u.id=f.user_id left join teacher_availability ta on ta.faculty_id=f.id where f.id=any($1::uuid[]) and f.active and (f.user_id is null or coalesce(u.active,true)) group by f.id,coalesce(to_jsonb(f)->>'full_name',u.full_name)`,[ids])
 ]);
 const byId=new Map(teachers.rows.map(t=>[t.teacher_id,{...t,used:[],periodsUsed:0}]));
 for(const row of used.rows){const t=byId.get(row.teacher_id);if(t){t.used.push({batch:row.batch,year:row.year,semester:row.semester,section:row.section_name||row.section,day:row.day,period:row.period,subject:row.subject_name});t.periodsUsed++;}}
 res.json({batch,year:yearNumber,teachers:[...byId.values()].map(t=>({...t,freePeriods:Math.max(0,Number(t.total_periods)-t.periodsUsed)}))});
}));
export const solverRequestState={request:async (url,payload,signal)=>fetch(`${url.replace(/\/$/,'')}/solve`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:signal||AbortSignal.timeout(Math.min(330000,(Number(payload.timeLimitSeconds)||60)*1000+30000))})};
export async function callTimetableSolver(url,payload){
 return solverRequestState.request(url,payload);
}

// Load the coordinator-owned sheet and its active semester for each year.
timetableGeneratorRouter.get('/config',safe(async(req,res)=>{
 const {departmentId,program='B.Tech',academicYear:requestedAcademicYear,year:requestedYear}=req.query;
 await requireDepartment(req,departmentId);
 if(!requestedAcademicYear||!program)throw Object.assign(new Error('Choose an academic year and programme.'),{status:400});
 const coordinatorSheet=(await pool.query('select id,version,data from coordinator_assignment_sheets where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,requestedAcademicYear])).rows[0];
 let snapshot=coordinatorSheet?.data||{years:[]};
 if(coordinatorSheet){
  const allowedRoomsRows=(await pool.query('select subject_code,array_agg(room_id order by room_id) room_ids from subject_allowed_rooms where department_id=$1 group by subject_code',[departmentId])).rows;
  const allowedRoomsByCode=new Map(allowedRoomsRows.map(row=>[row.subject_code,row.room_ids]));
  const labCourseRows=(await pool.query(`select x.id course_id,x.course_code,x.year_number,x.semester_number,x.sections,x.periods_per_week,x.custom_course_name,l.room_id,
   cr.main_pool_id,cr.alternate_pool_id,cr.alternate_max_sections,cr.locked,
   coalesce((select array_agg(vr.classroom_id order by vr.classroom_id) from lab_venue_rooms vr where vr.venue_id=cr.main_pool_id),array[l.room_id]) main_pool_rooms,
   coalesce((select array_agg(vr.classroom_id order by vr.classroom_id) from lab_venue_rooms vr where vr.venue_id=cr.alternate_pool_id),array[]::uuid[]) alternate_pool_rooms
   from lab_courses x join labs l on l.id=x.lab_id left join lab_course_rooms cr on cr.course_id=x.id
   where x.department_id=$1 and x.program=$2 and (x.academic_year=$3 or x.academic_year=(select academic_year from coordinator_assignment_sheets where department_id=$1 and program=$2 order by updated_at desc limit 1))`,[departmentId,program,requestedAcademicYear])).rows;
  const labCourseMap=new Map();for(const item of labCourseRows){const key=`${String(item.course_code||'').trim().toUpperCase()}:${item.year_number}:${item.semester_number}`,allowedRooms=item.main_pool_id?[...(item.main_pool_rooms||[]),...(!item.locked?(item.alternate_pool_rooms||[]):[])]:[item.room_id],labRoomPools=item.main_pool_id?[{id:item.main_pool_id,roomIds:item.main_pool_rooms||[],alternate:false},{...(item.alternate_pool_id?{id:item.alternate_pool_id,roomIds:item.alternate_pool_rooms||[],alternate:true,maxSections:Number(item.alternate_max_sections)||null}:{})}].filter(pool=>pool.id):[];const saved=labCourseMap.get(key)||{rooms:[],sectionRooms:{},sections:new Set(),periodsPerWeek:Number(item.periods_per_week),year:Number(item.year_number),semester:Number(item.semester_number),customCourseName:item.custom_course_name||'',labRoomPools:[]};saved.rooms.push(...allowedRooms);saved.labRoomPools.push(...labRoomPools);saved.periodsPerWeek=Math.max(Number(saved.periodsPerWeek)||1,Number(item.periods_per_week)||1);for(const section of item.sections||[]){const letter=String(section).trim().toUpperCase();saved.sections.add(letter);saved.sectionRooms[letter]=[...new Set([...(saved.sectionRooms[letter]||[]),...allowedRooms])];}labCourseMap.set(key,saved);if(item.custom_course_name){const nameKey=`NAME:${String(item.custom_course_name).trim().toLowerCase()}:${item.year_number}:${item.semester_number}`,byName=labCourseMap.get(nameKey)||{rooms:[],sectionRooms:{},sections:new Set(),periodsPerWeek:Number(item.periods_per_week),year:Number(item.year_number),semester:Number(item.semester_number),customCourseName:item.custom_course_name,labRoomPools:[]};byName.rooms.push(...allowedRooms);byName.labRoomPools.push(...labRoomPools);byName.periodsPerWeek=Math.max(Number(byName.periodsPerWeek)||1,Number(item.periods_per_week)||1);for(const section of item.sections||[]){const letter=String(section).trim().toUpperCase();byName.sections.add(letter);byName.sectionRooms[letter]=[...new Set([...(byName.sectionRooms[letter]||[]),...allowedRooms])];}labCourseMap.set(nameKey,byName);}}
  const sections=await ensureCoordinatorSections(departmentId,snapshot,requestedAcademicYear);
  const sectionByKey=new Map(sections.map(s=>[`${s.year_number}:${s.semester_number}:${normalizeSectionName(s.section_name)}`,s]));
  const teacherRows=(await pool.query(`select f.id,coalesce(to_jsonb(f)->>'full_name',u.full_name) full_name from faculty f left join users u on u.id=f.user_id where f.active and (f.user_id is null or coalesce(u.active,true))`)).rows;
  const facultyByKey=new Map(teacherRows.flatMap(t=>[[String(t.id).toLowerCase(),t.id],[String(t.full_name).toLowerCase(),t.id]]));
  snapshot=mapCoordinatorLabCourses(snapshot,labCourseMap,allowedRoomsByCode,sectionByKey,facultyByKey);
 }
 const activeRows=await pool.query('select year_number,semester_number from timetable_active_semesters where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,requestedAcademicYear]);
 const activeSemesters=Object.fromEntries(activeRows.rows.map(x=>[x.year_number,x.semester_number]));
 for(let year=1;year<=4;year++)if(!activeSemesters[year]){
  const yearData=(snapshot.years||[]).find(item=>Number(item.year)===year);
  const terms=[...(yearData?.semesters||[]),...(snapshot.semesters||[]).filter(item=>Number(item.year)===year)].filter(term=>Number(term.semester)>=year*2-1&&Number(term.semester)<=year*2&&Array.isArray(term.subjects)&&term.subjects.length);
  activeSemesters[year]=Number((terms.find(term=>Number(term.semester)===year*2-1)||terms.find(term=>Number(term.semester)===year*2))?.semester)||year*2-1;
 }
 const yearTerms=Array.from({length:4},(_,i)=>{
   const year=i+1,termSemester=activeSemesters[year]==null?null:Number(activeSemesters[year]);
   if(termSemester!==null&&![year*2-1,year*2].includes(termSemester))throw Object.assign(new Error(`Year ${year} must use semester ${year*2-1} or ${year*2}.`),{status:400});
   const term=termSemester===null?null:(snapshot.years||[]).find(x=>Number(x.year)===year)?.semesters?.find(x=>Number(x.semester)===termSemester)
   ||(snapshot.semesters||[]).find(x=>Number(x.year)===year&&Number(x.semester)===termSemester);
  return {year,semester:termSemester,term};
 });
 const rows=yearTerms.map(({year,semester:termSemester,term})=>{
   const subjects=(term?.subjects||[]).map(s=>({...s,year,semester:termSemester}));
  const sections=[...new Map(subjects.flatMap(s=>s.sections||[]).filter(s=>s.sectionId).map(s=>[s.sectionId,s])).values()];
  const assignedTeachers=(subject,section)=>section.facultyIds?.length?section.facultyIds:section.facultyId?[section.facultyId]:[];
  const missingSections=[...new Set(subjects.flatMap(s=>(s.sections||[]).filter(x=>x.sectionId&&((s.type==='lab'?new Set(assignedTeachers(s,x)).size!==3:!x.facultyId)||!x.confirmed)).map(x=>x.sectionName||x.sectionId)))];
  const batches=[...new Set(sections.map(x=>x.academicYear).filter(Boolean))];
  const batch=batches.join(', ')||'Batch not listed';
  const teachers=new Set(subjects.flatMap(s=>(s.sections||[]).flatMap(x=>assignedTeachers(s,x))));
  const electiveGroups=new Set(subjects.filter(s=>s.type==='elective').map(s=>s.electiveBlockKey||s.id));
   const totalCellCount=subjects.reduce((n,s)=>n+(s.sections||[]).length,0),assignedCellCount=subjects.reduce((n,s)=>n+(s.sections||[]).filter(x=>s.type==='lab'?new Set(assignedTeachers(s,x)).size===3:Boolean(x.facultyId)).length,0);
   const status=termSemester===null?'No semester':!subjects.length||!sections.length||assignedCellCount<totalCellCount?'Incomplete':'Ready';
   const message=termSemester===null?'Choose a semester for this year on the coordinator assignment sheet.':!subjects.length?'Choose a semester for this year on the coordinator assignment sheet.':!sections.length?'No sections are listed for this year.':assignedCellCount<totalCellCount?`${totalCellCount-assignedCellCount} subject cells are missing one or more required teachers.`:'All subject cells have their required teachers.';
   return {year,semester:termSemester,batch,academicYear:batches[0]||requestedAcademicYear||'',sectionCount:sections.length,subjectCount:subjects.length,assignedSectionCount:assignedCellCount,totalCellCount,assignedCellCount,missingSectionCount:totalCellCount-assignedCellCount,electiveGroupCount:electiveGroups.size,teacherCount:teachers.size,status,message,subjects};
 });
 const selectedYear=Number(requestedYear||3);
 if(!Number.isInteger(selectedYear)||selectedYear<1||selectedYear>4)throw Object.assign(new Error('Choose Year I, II, III, or IV.'),{status:400});
 const academicYear=requestedAcademicYear||rows.find(x=>x.year===selectedYear)?.academicYear||[...new Set(rows.flatMap(x=>x.subjects.flatMap(s=>s.sections||[]).map(x=>x.academicYear)).filter(Boolean))].sort()[0]||'';
 const settingResults=await Promise.all(rows.map(y=>pool.query('select settings from generation_settings where department_id=$1 and academic_year=$2 and semester_number=$3 and year_number=$4',[departmentId,y.academicYear||academicYear,y.semester,y.year])));
   const settings=Object.fromEntries(settingResults.flatMap((r,i)=>r.rows.length?[[rows[i].year,r.rows[0].settings]]:[]));
 const [ruleResult,teacherRows,roomRows,venueRows,allRoomsResult,closedSlotsResult]=await Promise.all([
  pool.query('select rules from generation_rules where department_id=$1 and program=$2 and academic_year=$3 and semester_number=$4',[departmentId,program,academicYear,rows.find(y=>y.year===selectedYear)?.semester||null]),
  pool.query(`select faculty_id,full_name,short_form,designation,needs_review,created_by,department from (select distinct f.id faculty_id,coalesce(to_jsonb(f)->>'full_name',u.full_name) full_name,f.short_form,coalesce(to_jsonb(f)->>'designation','Faculty') designation,coalesce(to_jsonb(f)->>'needs_review','false')='true' needs_review,f.created_by,d.name department,lower(coalesce(to_jsonb(f)->>'full_name',u.full_name)) sort_name from faculty f left join users u on u.id=f.user_id left join departments d on d.id=f.department_id where f.active and (f.user_id is null or coalesce(u.active,true))) faculty_list order by sort_name`),
  pool.query(`select p.year_number,array_agg(c.id order by c.room_code) room_ids,array_agg(c.room_code order by c.room_code) room_codes from room_year_pools p join classrooms c on c.id=p.classroom_id where c.active and not c.is_test and c.room_type='classroom' group by p.year_number`),
  pool.query(`select v.id,v.venue_name,v.year_numbers,v.subject_codes,v.active,coalesce(array_agg(c.room_code order by c.room_code) filter(where c.id is not null),array[]::text[]) room_codes from lab_venues v left join lab_venue_rooms vr on vr.venue_id=v.id left join classrooms c on c.id=vr.classroom_id where v.active group by v.id order by v.venue_name`),
  pool.query('select id,room_code,room_name,room_type,capacity,department_id from classrooms where active and not is_test and (department_id is null or department_id=$1) order by room_code',[departmentId]),
  pool.query('select s.room_id,s.day_of_week,s.period_start,s.period_end,s.note from room_closed_slots s join classrooms c on c.id=s.room_id where c.active and (c.department_id is null or c.department_id=$1)',[departmentId])
 ]);
 const preferenceSemester=Number(rows.find(y=>y.year===selectedYear)?.semester);
 const availability=teacherRows.rows.length&&Number.isInteger(preferenceSemester)?await pool.query('select faculty_id,availability from teacher_availability where department_id=$1 and semester_number=$2 and academic_year=$3 and faculty_id=any($4::uuid[])',[departmentId,preferenceSemester,academicYear,teacherRows.rows.map(t=>t.faculty_id)]):{rows:[]};
 const roomPools=Object.fromEntries(roomRows.rows.map(x=>[x.year_number,{count:x.room_ids.length,ids:x.room_ids,codes:x.room_codes}]));
 const labVenues=venueRows.rows.map(v=>({...v,roomCount:v.room_codes.length}));
 const labYears=new Set(rows.filter(y=>y.subjects.some(s=>s.type==='lab')).map(y=>y.year));
 const labRoomIds=new Set(allRoomsResult.rows.filter(room=>['lab','projects_lab'].includes(room.room_type)).map(room=>room.id));
  const resourceIssues=rows.filter(y=>{const venues=labVenues.filter(v=>v.roomCount>0&&v.year_numbers.includes(y.year)).length,courseLabRooms=new Set(y.subjects.filter(subject=>['lab','skill','project','projects_lab'].includes(String(subject.type||'').toLowerCase())).flatMap(subject=>subject.allowedRoomIds||[]).filter(id=>labRoomIds.has(id))).size,roomCount=roomPools[y.year]?.count||0,settingsForYear=settings[y.year]||{},days=(settingsForYear.days||[1,2,3,4,5,6]).length,periods=Number(settingsForYear.periodsPerDay)||6,classroomDemand=y.subjects.reduce((total,subject)=>total+(['lab','skill','project','projects_lab'].includes(String(subject.type||'').toLowerCase())?0:(subject.sections||[]).length*(Number(subject.periodsPerWeek)||4)),0)+y.sectionCount*2,classroomSupply=roomCount*days*periods;return(y.sectionCount&&(!roomCount||classroomSupply<classroomDemand))||(labYears.has(y.year)&&!venues&&!courseLabRooms);});
  const departmentName=(await pool.query('select name from departments where id=$1',[departmentId])).rows[0]?.name||'';
  res.json({departmentName,departmentId,program,academicYear,activeSemesters:Object.fromEntries(rows.map(y=>[y.year,y.semester])),years:rows.map(y=>({year:y.year,semesters:y.semester===null?[]:[{semester:y.semester,subjects:y.subjects}],...y})),yearSummaries:rows,subjects:rows.flatMap(y=>y.subjects),teachers:teacherRows.rows.map(t=>({...t,availability:availability.rows.find(a=>a.faculty_id===t.faculty_id)?.availability||{preset:'any',days:[1,2,3,4,5,6],maxPerDay:6,maxPerWeek:24,firstPeriodLimit:20}})),secondPersons:{count:teacherRows.rows.length,candidates:teacherRows.rows.map(t=>({id:t.faculty_id,name:t.full_name}))},settings,rules:ruleResult.rows[0]?.rules||{firstPeriodLimit:20,preferences:{spreadFirstPeriods:'low',noRepeat:'low',avoidGaps:'low',maxConsecutive:'low',fewerRoomChanges:'low',stability:'low'}},roomPools,labVenues,rooms:allRoomsResult.rows,roomClosedSlots:closedSlotsResult.rows,resourceIssues});
}));

timetableGeneratorRouter.put('/config',safe(async(req,res)=>{
 const {departmentId,program='B.Tech',academicYear,yearAcademicYears={},yearSemesters={},teacherAvailabilitySemester,settings,teacherAvailability={},rules={}}=req.body||{};
 await requireDepartment(req,departmentId);
 if(typeof academicYear!=='string'||!academicYear.trim()||academicYear.length>40||!settings||typeof settings!=='object'||Array.isArray(settings))throw Object.assign(new Error('Provide a department, academic year, and year settings.'),{status:400});
 const client=await pool.connect();
 try {
  await client.query('BEGIN');
  for(const [key,value] of Object.entries(settings)){
   const year=Number(key);
   if(!Number.isInteger(year)||year<1||year>4||!value||typeof value!=='object'||!Array.isArray(value.days)||!Number.isInteger(Number(value.periodsPerDay))||Number(value.periodsPerDay)<1||Number(value.periodsPerDay)>12)throw Object.assign(new Error('Each year needs working days and a valid periods-per-day value.'),{status:400});
   const yearSemester=Number(yearSemesters[key]);
   if(![year*2-1,year*2].includes(yearSemester))throw Object.assign(new Error('The selected year and academic semester do not match.'),{status:400});
   await client.query(`insert into generation_settings(department_id,academic_year,semester_number,year_number,settings,updated_by)
    values($1,$2,$3,$4,$5::jsonb,$6) on conflict(department_id,academic_year,semester_number,year_number)
    do update set settings=excluded.settings,updated_by=excluded.updated_by,updated_at=now()`,[departmentId,String(yearAcademicYears[key]||academicYear).trim(),yearSemester,year,JSON.stringify(value),req.user.sub]);
  }
  for(const [facultyId,value] of Object.entries(teacherAvailability)){
   if(!value||typeof value!=='object'||!Array.isArray(value.days)||!Number.isInteger(Number(value.maxPerDay))||!Number.isInteger(Number(value.maxPerWeek))||!Number.isInteger(Number(value.firstPeriodLimit))||Number(value.firstPeriodLimit)<0||Number(value.firstPeriodLimit)>6)throw Object.assign(new Error('Teacher availability values are incomplete. First-period allowance must be between 0 and 6 per week.'),{status:400});
   const mode=value.preset||'any',validModes=['any','mornings','afternoons','only','busy','custom'],validSlots=slots=>Array.isArray(slots)&&slots.every(slot=>Array.isArray(slot)&&slot.length===2&&Number.isInteger(Number(slot[0]))&&Number(slot[0])>=1&&Number(slot[0])<=6&&Number.isInteger(Number(slot[1]))&&Number(slot[1])>=1&&Number(slot[1])<=12);
   if(!validModes.includes(mode)||value.timingError)throw Object.assign(new Error(value.timingError||'Choose a valid teacher availability mode.'),{status:400});
   if(mode==='only'&&(!String(value.timingText||'').trim()||!validSlots(value.availableSlots)||!value.availableSlots.length))throw Object.assign(new Error('Only at these times needs valid days and periods.'),{status:400});
   if(mode==='busy'&&(!String(value.timingText||'').trim()||!validSlots(value.unavailableSlots)||!value.unavailableSlots.length))throw Object.assign(new Error('Busy at these times needs valid days and periods.'),{status:400});
   if(mode==='custom'&&(!validSlots(value.availableSlots)||!validSlots(value.unavailableSlots)))throw Object.assign(new Error('Custom availability needs valid day and period slots.'),{status:400});
   if(!value.days.every(day=>Number.isInteger(Number(day))&&Number(day)>=1&&Number(day)<=6))throw Object.assign(new Error('Teacher working days must be Monday to Saturday.'),{status:400});
   const exists=await client.query('select 1 from faculty where id=$1 and department_id=$2',[facultyId,departmentId]);
   if(!exists.rowCount)throw Object.assign(new Error('A selected teacher is outside this department.'),{status:403});
   const requestedAvailabilitySemester=Number(teacherAvailabilitySemester);
   const availabilitySemesters=teacherAvailabilitySemester!==undefined
    ? (Number.isInteger(requestedAvailabilitySemester)&&requestedAvailabilitySemester>=1&&requestedAvailabilitySemester<=8&&Object.values(yearSemesters).map(Number).includes(requestedAvailabilitySemester)?[requestedAvailabilitySemester]:[])
    : [...new Set(Object.values(yearSemesters).map(Number).filter(item=>Number.isInteger(item)&&item>=1&&item<=8))];
   if(teacherAvailabilitySemester!==undefined&&!availabilitySemesters.length)throw Object.assign(new Error('Choose a valid semester for these teacher preferences.'),{status:400});
   for(const availabilitySemester of availabilitySemesters)await client.query(`insert into teacher_availability(department_id,academic_year,semester_number,faculty_id,availability,updated_by)
    values($1,$2,$3,$4,$5::jsonb,$6) on conflict(department_id,academic_year,semester_number,faculty_id)
    do update set availability=excluded.availability,updated_by=excluded.updated_by,updated_at=now()`,[departmentId,academicYear.trim(),availabilitySemester,facultyId,JSON.stringify(value),req.user.sub]);
  }
  const savedRules={...rules,firstPeriodLimit:6};
  const ruleSemesters=[...new Set(Object.values(yearSemesters).map(Number).filter(value=>Number.isInteger(value)&&value>=1&&value<=8))];
  for(const ruleSemester of ruleSemesters)await client.query(`insert into generation_rules(department_id,program,academic_year,semester_number,rules,updated_by)
   values($1,$2,$3,$4,$5::jsonb,$6) on conflict(department_id,program,academic_year,semester_number)
    do update set rules=excluded.rules,updated_by=excluded.updated_by,updated_at=now()`,[departmentId,program,academicYear.trim(),ruleSemester,JSON.stringify(savedRules),req.user.sub]);
  await client.query('COMMIT');res.json({saved:true});
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}));

async function generateTimetable(req,res){
 const {departmentId,program='B.Tech',academicYear:requestedAcademicYear,semester,activeSemesters:requestedSemesters={},selectedYears:requestedYears,previous=[]}=req.body||{};
 await requireDepartment(req,departmentId);
 if(!requestedAcademicYear||!program)throw Object.assign(new Error('Choose an academic year and programme.'),{status:400});
 const coordinatorSheet=(await pool.query('select id,version,data from coordinator_assignment_sheets where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,requestedAcademicYear])).rows[0];
 if(!coordinatorSheet)throw Object.assign(new Error('No coordinator assignment sheet exists for this department, programme, and academic year.'),{status:404});
 let snapshot=coordinatorSheet.data;
 if(coordinatorSheet){
  const allowedRoomsRows=(await pool.query('select subject_code,array_agg(room_id order by room_id) room_ids from subject_allowed_rooms where department_id=$1 group by subject_code',[departmentId])).rows;
  const allowedRoomsByCode=new Map(allowedRoomsRows.map(row=>[row.subject_code,row.room_ids]));
  const labCourseRows=(await pool.query(`select x.course_code,x.year_number,x.semester_number,x.sections,x.periods_per_week,x.custom_course_name,l.room_id from lab_courses x join labs l on l.id=x.lab_id where x.department_id=$1 and x.program=$2 and (x.academic_year=$3 or x.academic_year=(select academic_year from coordinator_assignment_sheets where department_id=$1 and program=$2 order by updated_at desc limit 1))`,[departmentId,program,requestedAcademicYear])).rows;
  const labCourseMap=new Map();for(const item of labCourseRows){const key=`${String(item.course_code||'').trim().toUpperCase()}:${item.year_number}:${item.semester_number}`,saved=labCourseMap.get(key)||{rooms:[],sectionRooms:{},sections:new Set(),periodsPerWeek:Number(item.periods_per_week),year:Number(item.year_number),semester:Number(item.semester_number),customCourseName:item.custom_course_name||''};saved.rooms.push(item.room_id);saved.periodsPerWeek=Math.max(Number(saved.periodsPerWeek)||1,Number(item.periods_per_week)||1);for(const section of item.sections||[]){saved.sections.add(String(section).trim().toUpperCase());saved.sectionRooms[String(section).trim().toUpperCase()]=[...new Set([...(saved.sectionRooms[String(section).trim().toUpperCase()]||[]),item.room_id])];}labCourseMap.set(key,saved);if(item.custom_course_name){const nameKey=`NAME:${String(item.custom_course_name).trim().toLowerCase()}:${item.year_number}:${item.semester_number}`,byName=labCourseMap.get(nameKey)||{rooms:[],sectionRooms:{},sections:new Set(),periodsPerWeek:Number(item.periods_per_week),year:Number(item.year_number),semester:Number(item.semester_number),customCourseName:item.custom_course_name};byName.rooms.push(item.room_id);byName.periodsPerWeek=Math.max(Number(byName.periodsPerWeek)||1,Number(item.periods_per_week)||1);for(const section of item.sections||[]){const letter=String(section).trim().toUpperCase();byName.sections.add(letter);byName.sectionRooms[letter]=[...new Set([...(byName.sectionRooms[letter]||[]),item.room_id])];}labCourseMap.set(nameKey,byName);}}
  const sections=await ensureCoordinatorSections(departmentId,snapshot,requestedAcademicYear);
  const sectionByKey=new Map(sections.map(s=>[`${s.year_number}:${s.semester_number}:${normalizeSectionName(s.section_name)}`,s]));
  const facultyRows=(await pool.query(`select f.id,coalesce(to_jsonb(f)->>'full_name',u.full_name) full_name from faculty f left join users u on u.id=f.user_id where f.active and (f.user_id is null or coalesce(u.active,true))`)).rows;
  const facultyByKey=new Map(facultyRows.flatMap(t=>[[String(t.id).toLowerCase(),t.id],[String(t.full_name).toLowerCase(),t.id]]));
  snapshot=mapCoordinatorLabCourses(snapshot,labCourseMap,allowedRoomsByCode,sectionByKey,facultyByKey);
 }
 const activeRows=await pool.query('select year_number,semester_number from timetable_active_semesters where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,requestedAcademicYear]);
 const activeMap=Object.fromEntries(activeRows.rows.map(x=>[x.year_number,x.semester_number]));
 const availableYears=Array.from({length:4},(_,i)=>{const year=i+1,yearSemester=Number(requestedSemesters[year]||activeMap[year]);if(![year*2-1,year*2].includes(yearSemester))return {year,semester:null,term:null};const term=(snapshot.years||[]).find(x=>Number(x.year)===year)?.semesters?.find(x=>Number(x.semester)===yearSemester)||(snapshot.semesters||[]).find(x=>Number(x.year)===year&&Number(x.semester)===yearSemester);return {year,semester:yearSemester,term};});
 const yearSelection=requestedYears===undefined?availableYears.map(x=>x.year):requestedYears;
 if(!Array.isArray(yearSelection)||!yearSelection.length||yearSelection.some(y=>!Number.isInteger(Number(y))||Number(y)<1||Number(y)>4))throw Object.assign(new Error('Select at least one valid year for timetable generation.'),{status:400});
 const selectedYears=availableYears.filter(x=>yearSelection.map(Number).includes(x.year));
 for(const selected of selectedYears)if(![selected.year*2-1,selected.year*2].includes(selected.semester))throw Object.assign(new Error(`Set Year ${selected.year}'s active semester before generating.`),{status:409});
  const activeSemester=selectedYears[0]?.semester,activeSemesterMap=Object.fromEntries(selectedYears.map(x=>[x.year,x.semester]));
 const yearSummaries=selectedYears.map(({year,semester:yearSemester,term})=>({year,semester:yearSemester,academicYear:[...new Set((term?.subjects||[]).flatMap(s=>(s.sections||[]).map(x=>x.academicYear)).filter(Boolean))].sort()[0]||'',subjects:(term?.subjects||[]).map(s=>({...s,year,semester:yearSemester}))}));
 const subjects=yearSummaries.flatMap(y=>y.subjects);
 const missingAssignments=yearSummaries.flatMap(y=>!y.subjects.length||!y.subjects.some(s=>(s.sections||[]).length)?[`Year ${y.year} has no subjects or sections in the selected assignment sheet.`]:[]);
 if(missingAssignments.length)throw Object.assign(new Error(missingAssignments.join(' ')),{status:409});
 if(!subjects.length)throw Object.assign(new Error('The selected coordinator assignment sheet has no subjects for the active semester.'),{status:409});
 const academicYears=[...new Set(subjects.flatMap(s=>(s.sections||[]).map(x=>x.academicYear)).filter(Boolean))].sort();
 const academicYear=requestedAcademicYear||academicYears[0]||'';
 const selectedFacultyIds=[...new Set(subjects.flatMap(subject=>(subject.sections||[]).flatMap(section=>[...(section.facultyIds||[]),section.facultyId].filter(value=>typeof value==='string'&&/^[0-9a-f-]{36}$/i.test(value)))))];
 const [yearSettingResults,availabilityRows,ruleRow,facultyRows,venueRows,roomPoolRows,venueRoomRows,subjectMetaRows,allRoomsResult,closedSlotsResult,registryRows]=await Promise.all([
  Promise.all(yearSummaries.map(y=>pool.query('select year_number,settings from generation_settings where department_id=$1 and academic_year=$2 and semester_number=$3 and year_number=$4',[departmentId,y.academicYear||academicYear,y.semester,y.year]))),
  pool.query('select distinct on(faculty_id) faculty_id,availability from teacher_availability where department_id=$1 and academic_year=any($2::text[]) and semester_number=any($3::int[]) and faculty_id=any($4::uuid[]) order by faculty_id,updated_at desc',[departmentId,academicYears,selectedYears.map(y=>y.semester),selectedFacultyIds]),
  pool.query('select rules from generation_rules where department_id=$1 and program=$2 and academic_year=$3 and semester_number=$4',[departmentId,program,academicYear,selectedYears[0]?.semester||sem]),
  pool.query(`select f.id,f.department_id,coalesce(to_jsonb(f)->>'full_name',u.full_name) full_name from faculty f left join users u on u.id=f.user_id where f.id=any($1::uuid[]) and f.active and (f.user_id is null or coalesce(u.active,true))`,[selectedFacultyIds]),
  pool.query('select id,year_numbers,subject_codes,active from lab_venues where active order by venue_name'),
  pool.query(`select p.year_number,p.classroom_id,c.room_code from room_year_pools p join classrooms c on c.id=p.classroom_id where c.active and not c.is_test and c.room_type='classroom' order by p.year_number,c.room_code`),
  pool.query(`select venue_id,classroom_id from lab_venue_rooms order by venue_id,classroom_id`),
  Promise.resolve({rows:[]}),
  pool.query('select id,room_code,room_name,room_type,capacity from classrooms where active and not is_test and (department_id is null or department_id=$1) order by room_code',[departmentId]),
  pool.query('select s.room_id,s.day_of_week,s.period_start,s.period_end,s.note from room_closed_slots s join classrooms c on c.id=s.room_id where c.active and (c.department_id is null or c.department_id=$1)',[departmentId]),
  pool.query(`select r.*,d.evaluator_key from timetable_rules r join timetable_rule_definitions d on d.code=r.rule_code
   where r.status='active' and (r.department_id is null or r.department_id=$1) and (r.program is null or r.program=$2)
    and (r.academic_year is null or r.academic_year=any($3::text[]))
   order by r.scope_type,d.title`,[departmentId,program,[...new Set(yearSummaries.map(y=>y.academicYear||academicYear))]])
 ]);
 const yearSettings=Object.fromEntries(yearSummaries.map((y,index)=>[y.year,yearSettingResults[index].rows[0]?.settings||{days:[1,2,3,4,5,6],firstPeriodStart:'08:40',lastPeriodEnd:'14:30',periodsPerDay:6,lunchAfter:3,periodLength:50,special:'Default college hours'}]));
 const yearInfo=Object.fromEntries(yearSummaries.map(y=>[y.year,yearSettings[y.year]]));
 const roomById=new Map(allRoomsResult.rows.map(room=>[room.id,room]));
 for(const subject of subjects.filter(item=>['lab','skill','project'].includes(String(item.type||'').toLowerCase())&&(item.sections||[]).length)){
  const validTypes=subject.type==='lab'?['lab','projects_lab']:['lab','projects_lab','seminar_hall'];
  const allowed=(subject.allowedRoomIds||[]).filter(id=>{const room=roomById.get(id);return room&&validTypes.includes(room.room_type);});
  if(!allowed.length)continue;
 }
 const classMap=new Map();
 for(const subject of subjects)for(const section of subject.sections||[])if(section.sectionId){const year=Number(subject.year);classMap.set(section.sectionId,{id:section.sectionId,year,semester:Number(subject.semester),academicYear:section.academicYear||academicYear,name:section.sectionName,homeRoomId:section.homeRoomId||null,studentCount:Number(section.studentCount)||60,batchSize:Number(section.batchSize)||60,days:yearInfo[year]?.days||[1,2,3,4,5,6],periodsPerDay:Number(yearInfo[year]?.periodsPerDay||6),lunchAfter:Number(yearInfo[year]?.lunchAfter||3)});}
 const availabilityById=new Map(availabilityRows.rows.map(x=>[x.faculty_id,x.availability]));
 const facultyById=new Map(facultyRows.rows.map(x=>[x.id,x]));
 const facultyByKey=new Map(facultyRows.rows.flatMap(x=>[[String(x.id).toLowerCase(),x.id],[String(x.full_name).toLowerCase(),x.id]]));
 const tasks=[],assignmentErrors=[];
 for(const subject of subjects){
   const continuous=String(subject.type||'').toLowerCase()==='continuous',kind=['lab','skill','project','projects_lab'].includes(String(subject.type||'').toLowerCase())?'lab':continuous?'continuous':'theory',span=kind==='lab'?3:continuous?Number(subject.blockLength)||3:1;
   const hours=Number(subject.periodsPerWeek);
   if(subject.type!=='honours'&&(!Number.isInteger(hours)||hours<1))assignmentErrors.push(`${subject.name||subject.code}: enter a positive weekly period or lab-block count; the generator will not invent a default.`);
   const explicitLabBlocks=kind==='lab'&&subject.labBlocksPerWeek!=null?Number(subject.labBlocksPerWeek):null;
   if(kind==='lab'&&explicitLabBlocks==null&&Number.isInteger(hours)&&hours>0&&hours%span!==0)assignmentErrors.push(`${subject.name||subject.code}: ${hours} weekly lab period(s) do not make complete ${span}-period blocks.`);
   if(kind==='lab'&&explicitLabBlocks!=null&&(!Number.isInteger(explicitLabBlocks)||explicitLabBlocks<1||explicitLabBlocks>4))assignmentErrors.push(`${subject.name||subject.code}: lab blocks per week must be between 1 and 4.`);
  const occurrenceCount=subject.type==='honours'?(yearInfo[Number(subject.year)]?.days||[1,2,3,4,5,6]).length:kind==='lab'?(explicitLabBlocks==null?Math.max(0,Math.floor(hours/span)):Math.max(0,explicitLabBlocks)):Math.max(0,hours),aligned=['elective','honours'].includes(subject.type);
  for(let occurrence=0;occurrence<occurrenceCount;occurrence++){
   const groups=new Map();
    for(const section of subject.sections||[]){const raw=subject.assignments?.[section.sectionName]??section.facultyIds??section.facultyId,rawIds=(Array.isArray(raw)?raw:[raw]).filter(Boolean),resolved=rawIds.map(id=>facultyByKey.get(String(id).toLowerCase())).filter(Boolean),assignedIds=[...new Set(resolved)],teacherId=assignedIds[0]||null;if(kind==='lab'&&assignedIds.length!==3)assignmentErrors.push(`${subject.name||subject.code} in ${section.sectionName}: exactly three assigned lab teachers are required (one main and two assistants).`);else if(kind==='theory'&&assignedIds.length!==1)assignmentErrors.push(`${subject.name||subject.code} in ${section.sectionName}: exactly one assigned theory teacher is required.`);if(!section.confirmed&&!coordinatorSheet)continue;const teacherIds=kind==='lab'||kind==='continuous'?assignedIds:teacherId?[teacherId]:[],key=kind==='lab'||kind==='continuous'?`${section.sectionId}|${teacherIds.join('|')}`:['honours','elective'].includes(subject.type)?`${teacherId||'unassigned'}|${section.sectionId}`:`${section.sectionId}|${teacherId||'unassigned'}`;if(!groups.has(key))groups.set(key,{teacherId,teacherIds,classIds:[]});groups.get(key).classIds.push(section.sectionId);}
   for(const group of groups.values()){
    const id=`${subject.id}:${occurrence}:${group.classIds.slice().sort().join(',')}`;
    const metaSubject=subjectMetaRows.rows.find(x=>x.id===subject.id);const blockKey=subject.type==='elective'?(subject.electiveBlockKey||metaSubject?.elective_block_key||`year-${subject.year}-semester-${subject.semester}-electives`):null;
    const sectionMeta=(subject.sections||[]).find(section=>section.sectionId===group.classIds[0])||{};
    const roomRestricted=['lab','skill','project','projects_lab'].includes(String(subject.type||'').toLowerCase());
    const chosenRooms=[...new Set((subject.allowedRoomIds||[]).filter(roomId=>roomById.has(roomId)))];
    const homeRoom=sectionMeta.homeRoomId||null;
    const roomIds=kind==='continuous'?[]:roomRestricted?(sectionMeta.allowedRoomIds||chosenRooms):chosenRooms.length?chosenRooms:homeRoom?[homeRoom]:roomPoolRows.rows.filter(x=>x.year_number===Number(subject.year)).map(x=>x.classroom_id);
    const alignmentKey=subject.type==='honours'?`honours:${subject.year}:${occurrence}`:subject.type==='elective'?electiveAlignmentKey(blockKey||subject.code,subject.year,subject.semester,occurrence):'';
    const event={key:id,alignmentKey,classIds:group.classIds,subjectId:subject.id,subjectName:subject.name||subject.subjectName||subject.code,subjectCode:subject.code,teacherIds:group.teacherIds,secondPersonOptions:[],periodCount:span,type:kind==='lab'?'lab':kind==='continuous'?'continuous':subject.type==='honours'?'honours':blockKey?'elective':kind,electiveBlockKey:blockKey,roomIds,homeRoomId:homeRoom,studentCount:Number(sectionMeta.studentCount)||60,batchSize:Number(sectionMeta.batchSize)||60};
    const classYear=classMap.get(group.classIds[0])?.year;
    if(subject.type==='honours'){
     event.fixedPeriod=Number(yearInfo[classYear]?.periodsPerDay)||6;
     const honorDays=classMap.get(group.classIds[0])?.days||[];
     if(honorDays[occurrence])event.fixedDay=honorDays[occurrence];
    }
    const batchable=kind==='lab'||roomRestricted||(!continuous&&!['honours','library','counselling','elective'].includes(subject.type));
    const batchCount=batchable?Math.max(1,Math.ceil(event.studentCount/event.batchSize)):1;
    for(let batch=0;batch<batchCount;batch++)tasks.push({...event,key:batchCount>1?`${id}:B${batch+1}`:id,subjectName:batchCount>1?`${event.subjectName} Â· ${sectionMeta.sectionName||''}${String.fromCharCode(65+batch)}`:event.subjectName,batchSize:batchCount>1?Math.min(event.batchSize,event.studentCount-batch*event.batchSize):event.studentCount});
   }
  }
 }
  for(const section of classMap.values())for(const activity of ['library','counselling'])tasks.push({
  key:`${section.id}:${activity}`,classIds:[section.id],subjectId:null,subjectName:activity==='library'?'Library':'Counselling',
  teacherIds:[],secondPersonOptions:[],periodCount:1,type:activity,roomIds:[]
  });
 if(assignmentErrors.length)throw Object.assign(new Error(`The assignment sheet is incomplete: ${[...new Set(assignmentErrors)].join(' ')}`),{status:409,safeMessage:`The assignment sheet is incomplete: ${[...new Set(assignmentErrors)].join(' ')}`});
 const labPrecheck=[];
 for(const subject of subjects.filter(item=>['lab','skill','project','projects_lab'].includes(String(item.type||'').toLowerCase()))){
  const allowed=(subject.allowedRoomIds||[]).map(id=>roomById.get(id)).filter(room=>room&&['lab','projects_lab'].includes(room.room_type));
  const demand=labDemandBlocks(subject);
  const setting=yearInfo[Number(subject.year)]||{},days=setting.days||[1,2,3,4,5,6],periods=Number(setting.periodsPerDay)||6,lunch=Math.max(1,Math.min(periods-2,Number(setting.lunchAfter)||3));let supply=0;
  for(const room of allowed)for(const day of days)for(const start of [1,lunch+1]){if(start+2>periods)continue;const fits=(subject.sections||[]).some(section=>!room.capacity||Number(room.capacity)>=(Number(section.batchSize)||60));const closed=closedSlotsResult.rows.some(slot=>slot.room_id===room.id&&Number(slot.day_of_week)===Number(day)&&Number(slot.period_start)<=start+2&&Number(slot.period_end)>=start);if(fits&&!closed)supply++;}
  if(demand>supply)labPrecheck.push({courseCode:subject.code,courseName:subject.name||subject.code,year:Number(subject.year),needs:demand,available:supply,shortBy:demand-supply});
 }
 const teacherIds=new Set(tasks.flatMap(t=>t.teacherIds.concat(t.secondPersonOptions||[])));
 const targetSectionIds=[...classMap.keys()];
 const blockedRows=await pool.query(`select r.teacher_id "teacherId",r.room_id "roomId",r.section_id "sectionId",r.day,r.period,r.lab_group "labGroup",r.batch,r.year,r.section
  from timetable_reservations r join academic_sections s on s.id=r.section_id
  where r.status='published' and s.department_id=$1 and r.section_id<>all($2::uuid[])
   and (r.teacher_id=any($3::uuid[]) or r.room_id=any($4::uuid[]) or r.section_id=any($2::uuid[]))`,[departmentId,targetSectionIds,[...teacherIds],allRoomsResult.rows.map(room=>room.id)]);
 for(const closed of closedSlotsResult.rows)for(let period=Number(closed.period_start);period<=Number(closed.period_end);period++)blockedRows.rows.push({roomId:closed.room_id,day:Number(closed.day_of_week),period,note:closed.note,closed:true});
 const globalFirstLimit=6;
 const teachers=[...teacherIds].map(id=>{const av=availabilityById.get(id)||{};const configuredFirstLimit=Number(av.firstPeriodLimit??1),availableSlots=av.preset==='only'?av.availableSlots:av.preset==='custom'?(av.availableSlots||av.customSlots):undefined;return {id,name:facultyById.get(id)?.full_name||'Faculty',preset:av.preset||'any',days:av.days||[1,2,3,4,5,6],availableSlots,maxPerDay:Number(av.maxPerDay??6),maxPerWeek:Number(av.maxPerWeek??24),firstPeriodLimit:Math.min(configuredFirstLimit>=20?1:Math.max(0,configuredFirstLimit),globalFirstLimit),unavailableSlots:av.unavailableSlots||[]};});
 const weightKeys={spreadFirstPeriods:'firstPeriodFairness',noRepeat:'sameSubjectPerDay',avoidGaps:'teacherGaps',maxConsecutive:'maxConsecutive',stability:'stability'};
 const periodList=[...new Set([...classMap.values()].flatMap(c=>Array.from({length:c.periodsPerDay},(_,i)=>`${c.year}:${i+1}`)))].map(key=>{const [year,period]=key.split(':').map(Number),settings=yearInfo[year]||{};return {year,period,start:periodClock(settings,period),end:periodEndClock(settings,period,1)};});
 const electiveBlocks=[...new Set(tasks.map(t=>t.electiveBlockKey).filter(Boolean))].map(key=>({key,groups:tasks.filter(t=>t.electiveBlockKey===key).map(t=>({taskKey:t.key,subjectId:t.subjectId,classIds:t.classIds,teacherId:t.teacherIds[0],roomIds:t.roomIds}))}));
 const roomYear=new Map(roomPoolRows.rows.map(row=>[row.classroom_id,row.year_number]));
 tasks.sort((a,b)=>(a.type==='lab'?0:1)-(b.type==='lab'?0:1));
  const payload={selection:{coordinatorSheetId:coordinatorSheet?.id||null,semester:activeSemester,activeSemesters:activeSemesterMap},years:[...new Set([...classMap.values()].map(c=>c.year))].map(year=>({year,semester:activeSemesterMap[year],settings:yearInfo[year]})),periods:periodList,classes:[...classMap.values()],tasks,teachers,rooms:allRoomsResult.rows.map(room=>({id:room.id,name:room.room_code,year:roomYear.get(room.id),type:room.room_type,capacity:room.capacity,active:true})),secondPersons:teachers.map(t=>({id:t.id})),labVenues:venueRows.rows.map(v=>({id:v.id,years:v.year_numbers,subjectCodes:v.subject_codes||[],active:v.active,roomIds:venueRoomRows.rows.filter(r=>r.venue_id===v.id).map(r=>r.classroom_id)})),electiveBlocks,labPrecheck,rules:registryRows.rows,allowBestEffort:false,lockedCells:[],blockedSlots:blockedRows.rows,fixedEvents:[],previous:Array.isArray(previous)?previous:[],weights:Object.fromEntries(Object.entries(ruleRow.rows[0]?.rules?.preferences||{}).map(([k,v])=>[weightKeys[k]||k,v==='High'?5:v==='Medium'?3:1])),timeLimitSeconds:Math.min(300,Math.max(1,Number(req.body?.timeBudgetSeconds)||45)),randomSeed:42};
 if(req.body?.previousVersionId){
  const prior=(await pool.query(`select id,solver_input,solver_result,department_id,academic_year,semester_number,structure_id,handoff_submission_id,coordinator_sheet_id from timetable_schedule_versions where id=$1`,[req.body.previousVersionId])).rows[0];
  const priorSemester=Number(prior?.settings_snapshot?.activeSemesters?.[selectedYears[0]?.year]||prior?.semester_number);
  if(!prior||prior.department_id!==departmentId||prior.academic_year!==academicYear||priorSemester!==activeSemester||prior.coordinator_sheet_id!==coordinatorSheet.id)throw Object.assign(new Error('Choose a previous timetable from the selected assignment sheet and semester.'),{status:400});
  await requireDepartment(req,prior.department_id);
  payload.previous=(prior.solver_result?.events||[]).map(e=>({taskKey:e.key,day:e.day,period:e.period,roomId:e.roomId||null}));
  const locked=(await pool.query(`select distinct e.id,e.event_key,e.day_of_week,e.period_start,g.group_key from timetable_schedule_locked_cells l join timetable_schedule_events e on e.id=l.event_id left join timetable_schedule_elective_groups g on g.event_id=e.id where l.version_id=$1`,[prior.id])).rows;
  for(const lock of locked){const keys=lock.group_key?[lock.group_key]:[lock.event_key];for(const taskKey of keys)payload.lockedCells.push({taskKey,day:lock.day_of_week,period:lock.period_start});}
 }
 const db=await pool.connect();let runId;
 try{runId=(await db.query(`insert into generation_runs(department_id,academic_year,semester_number,inputs_snapshot,status,created_by) values($1,$2,$3,$4::jsonb,'solving',$5) returning id`,[departmentId,academicYear,activeSemester,JSON.stringify(payload),req.user.sub])).rows[0].id;}finally{db.release();}
 let response,result,localFallback=false;
 try{
  if(!env.timetableSolverUrl)throw new Error('TIMETABLE_SOLVER_URL is not configured.');
  response=await solverRequestState.request(env.timetableSolverUrl,payload,req.timetableAbortController?.signal);
  if(!response.ok)throw new Error(`Timetable solver returned HTTP ${response.status}.`);
  result=await response.json();
  if(result.status==='infeasible')throw new Error(result.explanation||'The remote solver could not satisfy the timetable conditions.');
 }catch(error){
  if(req.timetableAbortController?.signal.aborted){await pool.query(`update generation_runs set status='cancelled',explanation='Generation was cancelled.' where id=$1`,[runId]);throw Object.assign(new Error('Generation was cancelled.'),{status:409,safeMessage:'Generation was cancelled.'});}
  localFallback=true;payload.allowBestEffort=false;
  result=solveTimetableLocally(payload,{maxMs:30000});
  result.localSolver=true;
  await pool.query(`update generation_runs set inputs_snapshot=$2::jsonb where id=$1`,[runId,JSON.stringify(payload)]);
 }
 if(result.status==='infeasible'&&req.timetableRunId&&!localFallback){
  const candidates=payload.rules.filter(rule=>rule.mode==='strict'&&rule.scope_type!=='always'&&rule.can_ignore!==false).slice(0,5),suggestions=[];
  for(const rule of candidates){
   try{
    const variant={...payload,timeLimitSeconds:Math.min(4,Number(payload.timeLimitSeconds)||4),rules:payload.rules.map(item=>item.id===rule.id?{...item,mode:'preferred'}:item)};
    const trialResponse=await solverRequestState.request(env.timetableSolverUrl,variant);if(!trialResponse.ok)continue;const trial=await trialResponse.json();if(trial.status!=='feasible')continue;
    const stillStrict=checkGeneratedTimetable(payload,trial),withoutTarget=checkGeneratedTimetable({...payload,rules:payload.rules.filter(item=>item.id!==rule.id)},trial);
    if(stillStrict.valid||!withoutTarget.valid)continue;
    const suggestion={ruleId:rule.id,ruleCode:rule.rule_code,title:rule.title,explanation:`Changing “${rule.title}” from Strict to Preferred produced a complete schedule while the other strict rules still passed.`,changedTeacherIds:rule.scope_type==='teacher'?[rule.scope_ref]:[]};
    const proposedRule={mode:'preferred',params:rule.params};const cost={rank:Number(rule.weight)||1,tradeoff:`This rule may be violated; other configured strict rules were checked.`};
    const saved=(await pool.query(`insert into timetable_run_suggestions(run_id,rule_id,suggestion,proposed_rule,cost)
     values($1,$2,$3::jsonb,$4::jsonb,$5::jsonb) returning id`,[req.timetableRunId,rule.id,JSON.stringify(suggestion),JSON.stringify(proposedRule),JSON.stringify(cost)])).rows[0];
    suggestions.push({...suggestion,id:saved.id,proposedRule,cost});
   }catch(error){console.warn('Timetable rule relaxation check failed:',error.message);}
  }
  result.suggestions=suggestions;await pool.query('update timetable_runs set suggestions=$2::jsonb,updated_at=now() where id=$1',[req.timetableRunId,JSON.stringify(suggestions)]);
 }
 const expected=new Map(payload.tasks.map(task=>[task.key,task]));
  if(result.status==='feasible'){
  const seen=new Set();
  const notPlacedKeys=new Set((result.notPlaced||[]).map(item=>item.key));
  if(!Array.isArray(result.events))throw Object.assign(new Error('The solver returned an invalid schedule. Retry generation.'),{status:503});
  for(const event of result.events){
   const task=expected.get(event.key);
   if(!task||seen.has(event.key)||Number(event.periodCount)!==Number(task.periodCount)||!Array.isArray(event.classIds)||[...event.classIds].sort().join('|')!==[...task.classIds].sort().join('|')||!Array.isArray(event.teacherIds)||event.teacherIds.join('|')!==task.teacherIds.join('|')||!Number.isInteger(Number(event.day))||!Number.isInteger(Number(event.period))||Number(event.day)<1||Number(event.day)>6||Number(event.period)<1){
    await pool.query("update generation_runs set status='failed',explanation=$2 where id=$1",[runId,'The solver returned a schedule that did not match its saved inputs.']);
    throw Object.assign(new Error('The solver returned a schedule that did not match its saved inputs. Retry generation.'),{status:503});
   }
   seen.add(event.key);
  }
  if([...notPlacedKeys].some(key=>!expected.has(key))||seen.size+notPlacedKeys.size!==expected.size||[...seen].some(key=>notPlacedKeys.has(key))){await pool.query("update generation_runs set status='failed',explanation=$2 where id=$1",[runId,'The solver omitted or misclassified one or more assignments.']);throw Object.assign(new Error('The solver omitted or misclassified one or more assignments. Retry generation.'),{status:503});}
   if(notPlacedKeys.size){result.status='infeasible';result.explanation='The solver could not place every required assignment without violating a hard constraint. No draft was saved.';result.events=[];}
   else{const verification=checkGeneratedTimetable(payload,result);result.verification=verification;if(!verification.valid){result.status='infeasible';result.explanation=`Independent validation rejected the schedule: ${verification.errors.join(' ')}`;result.notPlaced=verification.errors.map((reason,index)=>({key:`validation-${index+1}`,subjectName:'Constraint validation',reason,suggestions:[]}));result.events=[];}}
 }
  const inputWarnings=tasks.filter(task=>['library','counselling'].includes(task.type)&&!task.teacherIds?.length).map(task=>`${task.subjectName}: no teacher is configured for this fixed activity.`);
 if(inputWarnings.length)result.warnings=[...new Set([...(result.warnings||[]),...inputWarnings])];
 const status=result.status==='feasible'?'succeeded':'infeasible';
 await pool.query('update generation_runs set status=$2,result_snapshot=$3::jsonb,solve_time_ms=$4,explanation=$5 where id=$1',[runId,status,JSON.stringify(result),Number(result.solveTimeMs||0),result.explanation||null]);
 let scheduleVersionId=null;
 if(status==='succeeded'){
  const client=await pool.connect();
  try{
   await client.query('begin');
   const versionNumber=Number((await client.query('select coalesce(max(version_number),0)+1 n from timetable_schedule_versions where department_id=$1 and academic_year=$2 and semester_number=$3',[departmentId,academicYear,activeSemester])).rows[0].n);
   const version=(await client.query(`insert into timetable_schedule_versions(department_id,academic_year,semester_number,coordinator_sheet_id,version_number,status,settings_snapshot,solver_input,solver_result,created_by)
   values($1,$2,$3,$4,$5,'draft',$6::jsonb,$7::jsonb,$8::jsonb,$9) returning id`,[departmentId,academicYear,activeSemester,coordinatorSheet?.id||null,versionNumber,JSON.stringify({program,years:yearInfo,semester:activeSemester,activeSemesters:activeSemesterMap}),JSON.stringify(payload),JSON.stringify(result),req.user.sub])).rows[0];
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
 res.status(status==='succeeded'?200:422).json({runId,scheduleVersionId,...result,academicYear,semester:activeSemester,activeSemesters:activeSemesterMap,departmentId,summary:{events:result.events?.length||0,unplaced:result.notPlaced?.length||0,teacherClashes:0,labBlocks:(result.events||[]).filter(x=>x.type==='lab').length,electiveBlocks:new Set((result.events||[]).map(x=>x.alignmentKey).filter(Boolean)).size}});
}
timetableGeneratorRouter.post('/config/generate',safe(generateTimetable));

// A non-persistent solver smoke test for the checked-in complex sample. The
// fixture uses synthetic IDs and is intentionally kept out of college tables.
timetableGeneratorRouter.post('/config/sample-run',safe(async(req,res)=>{
 const payload=JSON.parse(await readFile(new URL('../../../solver/fixtures/sample-semester.json',import.meta.url),'utf8'));
 payload.timeLimitSeconds=Math.min(120,Math.max(10,Number(req.body?.timeBudgetSeconds)||60));
 let result;
 try{
  if(!env.timetableSolverUrl)throw new Error('TIMETABLE_SOLVER_URL is not configured.');
  const response=await callTimetableSolver(env.timetableSolverUrl,payload);
  if(!response.ok)throw Object.assign(new Error(`The sample solver returned HTTP ${response.status}.`),{status:502});
  result=await response.json();
 }catch{
  result=solveTimetableLocally(payload,{maxMs:30000});
  result.localSolver=true;
 }
 const verification=result.status==='feasible'?checkGeneratedTimetable(payload,result):null;
 if(result.status==='feasible'&&!verification.valid){result.status='infeasible';result.explanation=`Independent validation rejected the sample schedule: ${verification.errors.join(' ')}`;result.notPlaced=verification.errors.map((reason,index)=>({key:`validation-${index+1}`,subjectName:'Constraint validation',reason}));result.events=[];}
 res.json({sample:'III CSE Semester 6 · Complex constraints',sectionCount:payload.classes.length,eventCount:payload.tasks.length,ruleCount:payload.rules.length,result,verification});
}));

const activeTimetableRuns=new Map();
timetableGeneratorRouter.post('/config/runs/start',safe(async(req,res)=>{
 const {departmentId,academicYear,program='B.Tech',selectedYears=[],timeBudgetSeconds=60}=req.body||{};
 await requireDepartment(req,departmentId);
 if(!academicYear||!Array.isArray(selectedYears)||!selectedYears.length)throw Object.assign(new Error('Choose an academic year and at least one year of study.'),{status:400});
 const budget=Math.min(300,Math.max(1,Number(timeBudgetSeconds)||60)),id=randomUUID(),controller=new AbortController();
 await pool.query(`insert into timetable_runs(id,department_id,scope,rule_snapshot,input_snapshot,status,budget_seconds,created_by)
  values($1,$2,$3::jsonb,'[]'::jsonb,'{}'::jsonb,'queued',$4,$5)`,[id,departmentId,JSON.stringify({academicYear,program,selectedYears}),budget,req.user.sub]);
 activeTimetableRuns.set(id,{controller,startedAt:Date.now()});
 const jobRequest={...req,body:{...req.body,timeBudgetSeconds:budget},timetableAbortController:controller,timetableRunId:id};
 setImmediate(async()=>{
  try{
   await pool.query("update timetable_runs set status='solving',started_at=now(),updated_at=now() where id=$1 and status='queued'",[id]);
   const mockResponse={statusCode:200,status(code){this.statusCode=code;return this;},async json(data){
    const completed={...data,timetableRunId:id};
    const status=data?.status==='feasible'?'done':data?.status==='infeasible'?'infeasible':this.statusCode>=500?'failed':'failed';
    await pool.query(`update timetable_runs set status=$2,violations=$3::jsonb,result_ref=$4,finished_at=now(),updated_at=now()
     where id=$1`,[id,controller.signal.aborted?'cancelled':status,JSON.stringify(completed),data?.scheduleVersionId||null]);
   }};
   await generateTimetable(jobRequest,mockResponse);
  }catch(error){await pool.query("update timetable_runs set status=$2,violations=$3::jsonb,finished_at=now(),updated_at=now() where id=$1",[id,controller.signal.aborted?'cancelled':'failed',JSON.stringify({message:error.safeMessage||error.message||'Generation failed.'})]).catch(()=>{});}
  finally{activeTimetableRuns.delete(id);}
 });
 res.status(202).json({runId:id,status:'queued',budgetSeconds:budget});
}));
timetableGeneratorRouter.get('/config/runs/:id([0-9a-fA-F-]{36})/status',safe(async(req,res)=>{
 const row=(await pool.query('select id,department_id,status,budget_seconds,started_at,finished_at,violations,suggestions,result_ref,created_at from timetable_runs where id=$1',[req.params.id])).rows[0];
 if(!row)throw Object.assign(new Error('Timetable run was not found.'),{status:404});await requireDepartment(req,row.department_id);res.json({run:row,result:row.violations});
}));
timetableGeneratorRouter.post('/config/runs/:id([0-9a-fA-F-]{36})/cancel',safe(async(req,res)=>{
 const row=(await pool.query('select department_id,status from timetable_runs where id=$1 for update',[req.params.id])).rows[0];
 if(!row)throw Object.assign(new Error('Timetable run was not found.'),{status:404});await requireDepartment(req,row.department_id);
 if(!['queued','pre_check','solving','improving'].includes(row.status))throw Object.assign(new Error('This timetable run is already complete.'),{status:409});
 activeTimetableRuns.get(req.params.id)?.controller.abort();
 await pool.query("update timetable_runs set status='cancelled',finished_at=now(),updated_at=now() where id=$1",[req.params.id]);res.json({cancelled:true,keepBest:false});
}));
timetableGeneratorRouter.post('/config/runs/:id([0-9a-fA-F-]{36})/suggestions/:suggestionId([0-9a-fA-F-]{36})/accept',safe(async(req,res)=>{
 const db=await pool.connect();try{await db.query('begin');
  const row=(await db.query(`select s.*,r.department_id,r.program,r.academic_year,r.year_of_study,r.semester,r.scope_type,r.scope_ref,r.rule_code,r.params old_params,r.mode old_mode,r.weight,r.source,r.status rule_status,r.note
   from timetable_run_suggestions s join timetable_rules r on r.id=s.rule_id join timetable_runs t on t.id=s.run_id
   where s.id=$1 and s.run_id=$2 for update of s,r`,[req.params.suggestionId,req.params.id])).rows[0];
  if(!row)throw Object.assign(new Error('Suggestion was not found for this run.'),{status:404});await requireDepartment(req,row.department_id,db);
  if(row.status!=='pending')throw Object.assign(new Error('This suggestion has already been decided.'),{status:409});
  if(row.source==='system'||row.rule_status!=='active')throw Object.assign(new Error('This rule can no longer be changed. Refresh the run and try again.'),{status:409});
  const proposal=row.proposed_rule||{},mode=proposal.mode;if(!['strict','preferred','ignored'].includes(mode))throw Object.assign(new Error('The proposed rule change is invalid.'),{status:409});
  const nextParams=proposal.params||row.old_params,oldValue={rule_code:row.rule_code,params:row.old_params,mode:row.old_mode,weight:row.weight,note:row.note},newValue={rule_code:row.rule_code,params:nextParams,mode,weight:row.weight,note:row.note};
  const saved=(await db.query('update timetable_rules set params=$2::jsonb,mode=$3,updated_at=now() where id=$1 returning id',[row.rule_id,JSON.stringify(nextParams),mode])).rows[0];
  await db.query(`insert into rule_change_log(rule_id,rule_code,action,old_value,new_value,changed_by,reason,run_id,suggestion_id)
   values($1,$2,'accept_suggestion',$3::jsonb,$4::jsonb,$5,$6,$7,$8)`,[saved.id,row.rule_code,JSON.stringify(oldValue),JSON.stringify(newValue),req.user.sub,'Coordinator accepted an infeasibility suggestion.',req.params.id,req.params.suggestionId]);
  await db.query("update timetable_run_suggestions set status='accepted',decided_by=$2,decided_at=now() where id=$1",[req.params.suggestionId,req.user.sub]);
  await db.query('commit');res.json({accepted:true,ruleId:row.rule_id,mode});
 }catch(error){await db.query('rollback');throw error;}finally{db.release();}
}));
timetableGeneratorRouter.post('/config/runs/:id([0-9a-fA-F-]{36})/suggestions/:suggestionId([0-9a-fA-F-]{36})/ignore',safe(async(req,res)=>{
 const row=(await pool.query(`select s.id,s.status,r.department_id from timetable_run_suggestions s join timetable_rules r on r.id=s.rule_id where s.id=$1 and s.run_id=$2`,[req.params.suggestionId,req.params.id])).rows[0];
 if(!row)throw Object.assign(new Error('Suggestion was not found for this run.'),{status:404});await requireDepartment(req,row.department_id);
 if(row.status!=='pending')throw Object.assign(new Error('This suggestion has already been decided.'),{status:409});
 await pool.query("update timetable_run_suggestions set status='ignored',decided_by=$2,decided_at=now() where id=$1",[row.id,req.user.sub]);res.json({ignored:true});
}));

function periodClock(settings,period){
 const [hh,mm]=String(settings?.firstPeriodStart||'08:40').split(':').map(Number);let mins=hh*60+mm+(period-1)*Number(settings?.periodLength||50);if(period>Number(settings?.lunchAfter||3))mins+=Number(settings?.lunchDuration||50);return `${String(Math.floor(mins/60)%24).padStart(2,'0')}:${String(mins%60).padStart(2,'0')}:00`;
}
function periodEndClock(settings,period,length){const start=periodClock(settings,period+length-1).split(':').map(Number);let mins=start[0]*60+start[1]+Number(settings?.periodLength||50);return `${String(Math.floor(mins/60)%24).padStart(2,'0')}:${String(mins%60).padStart(2,'0')}:00`;}
async function insertScheduleEvent(db,versionId,event,task,meta,venueRoomRows,yearInfo,classMap){
 const settings=yearInfo[classMap.get(event.classIds?.[0])?.year]||{};
 const title=task.subjectName||event.subjectName||'Class';
 const fixed=['honours','library','counselling'].includes(event.type);
 const entryType=event.type==='lab'?'lab':event.type==='continuous'?'continuous':event.type==='library'||event.type==='counselling'?event.type:'class';
 const row=(await db.query(`insert into timetable_schedule_events(version_id,event_key,event_type,semester_subject_id,subject_id,title,day_of_week,period_start,period_end,entry_type,lab_venue_id,room_id,lab_id,metadata)
  values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,(select id from labs where room_id=$12),$13::jsonb) returning id`,[versionId,event.key,fixed?'fixed':'class',meta?.id,meta?.subject_id,title,event.day,event.period,event.period+event.periodCount-1,entryType,event.labVenueId,event.roomId||null,JSON.stringify({startTime:periodClock(settings,event.period),endTime:periodEndClock(settings,event.period,event.periodCount),roomId:event.roomId||null,periodCount:event.periodCount,batchSize:event.batchSize||null})])).rows[0];
 for(const sectionId of event.classIds||[])await db.query('insert into timetable_schedule_event_sections(event_id,academic_section_id) values($1,$2) on conflict do nothing',[row.id,sectionId]);
 for(let i=0;i<(event.teacherIds||[]).length;i++)await db.query('insert into timetable_schedule_event_staff(event_id,faculty_id,staff_role) values($1,$2,$3) on conflict do nothing',[row.id,event.teacherIds[i],event.type==='continuous'?'main':i?'assistant':'main']);
 for(const id of event.secondPersonIds||[])await db.query("insert into timetable_schedule_event_staff(event_id,faculty_id,staff_role) values($1,$2,'second_person') on conflict do nothing",[row.id,id]);
 if(event.roomId)await db.query('insert into timetable_schedule_event_rooms(event_id,classroom_id,room_role) values($1,$2,$3) on conflict do nothing',[row.id,event.roomId,entryType==='lab'?'lab':'classroom']);
 else if(event.labVenueId){const selected=event.labRoomIds?.length?event.labRoomIds:venueRoomRows.filter(x=>x.venue_id===event.labVenueId).map(x=>x.classroom_id).slice(0,2);for(const roomId of selected)await db.query("insert into timetable_schedule_event_rooms(event_id,classroom_id,room_role) values($1,$2,'lab') on conflict do nothing",[row.id,roomId]);}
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
   if(task.type==='lab'){const assignedTeam=new Set([...(event.teacherIds||[]),...(event.secondPersonIds||[])]);if(event.periodCount!==3||(event.period!==1&&event.period!==Number(cls.lunchAfter)+1)||!event.roomId||assignedTeam.size<2)throw Object.assign(new Error('A lab needs three periods, a main teacher, an assistant, a selected lab room, and a valid half-day start.'),{status:400});}
   if(task.type==='continuous'&&(event.periodCount<2||event.period<=Number(cls.lunchAfter)&&event.period+event.periodCount-1>Number(cls.lunchAfter)||event.period>Number(cls.lunchAfter)&&event.period+event.periodCount-1>cls.periodsPerDay||event.roomId))throw Object.assign(new Error('A continuous block must stay on one side of lunch and use the section classroom, with no assigned room.'),{status:400});
   const selectedRoom=row.inputs_snapshot.rooms?.find(room=>room.id===event.roomId);
   if(event.roomId&&!selectedRoom)throw Object.assign(new Error('Choose a room from the Rooms and Labs master list.'),{status:400});
   if(event.roomId&&task.roomIds?.length&&!task.roomIds.includes(event.roomId))throw Object.assign(new Error(`${task.subjectName} can only use its allowed rooms. Choose one of those rooms.`),{status:409});
   if(event.roomId&&selectedRoom?.capacity&&Number(task.batchSize||0)>Number(selectedRoom.capacity))throw Object.assign(new Error(`${task.subjectName} batch size exceeds ${selectedRoom.room_code}'s capacity.`),{status:409});
   if(event.roomId&&(row.inputs_snapshot.blockedSlots||[]).some(slot=>slot.roomId===event.roomId&&Number(slot.day)===event.day&&Number(slot.period)>=event.period&&Number(slot.period)<event.period+event.periodCount))throw Object.assign(new Error('That room is closed during the selected slot.'),{status:409});
   for(const tid of [...(event.teacherIds||[]),...(event.secondPersonIds||[])]){const t=(row.inputs_snapshot.teachers||[]).find(x=>x.id===tid);if(!t)throw Object.assign(new Error('Choose a teacher from the confirmed assignments.'),{status:400});if(t.availableSlots&&!Array.from({length:event.periodCount},(_,i)=>[event.day,event.period+i]).every(slot=>t.availableSlots.some(x=>Number(x[0])===slot[0]&&Number(x[1])===slot[1])))throw Object.assign(new Error(`${t.name} is unavailable in that period.`),{status:409});}
   keys.add(event.key);
  }
  for(let i=0;i<events.length;i++)for(let j=i+1;j<events.length;j++){
   const a=events[i],b=events[j];if(a.day!==b.day)continue;
   const overlap=a.period<b.period+b.periodCount&&b.period<a.period+a.periodCount;if(!overlap)continue;
   const taskA=tasks.get(a.key),taskB=tasks.get(b.key);if(a.classIds.some(id=>b.classIds.includes(id))&&['lab','continuous'].includes(taskA?.type)&&['lab','continuous'].includes(taskB?.type))throw Object.assign(new Error('A section can have at most one lab or continuous block per day.'),{status:409});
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
 const {departmentId,academicYear,semester,submissionId,year}=req.query;await requireDepartment(req,departmentId);const sem=semester?Number(semester):null,yearNumber=year?Number(year):null;
 if(yearNumber!==null&&(!Number.isInteger(yearNumber)||yearNumber<1||yearNumber>4))throw Object.assign(new Error('Choose Year I, II, III, or IV.'),{status:400});
 const versions=await pool.query(`select v.id,v.version_number,v.status,v.created_at,v.updated_at,v.published_at,v.academic_year,v.semester_number,v.handoff_submission_id,
  array(select distinct sections.year_number from (select x.year_number from timetable_schedule_events e join timetable_schedule_event_sections es on es.event_id=e.id join academic_sections x on x.id=es.academic_section_id where e.version_id=v.id union select x.year_number from timetable_schedule_events e join timetable_schedule_elective_groups g on g.event_id=e.id join timetable_schedule_elective_group_sections gs on gs.group_id=g.id join academic_sections x on x.id=gs.academic_section_id where e.version_id=v.id) sections order by sections.year_number) years,
  coalesce((select json_agg(json_build_object('year',sections.year_number,'section',sections.section_name,'semester',sections.semester_number) order by sections.year_number,sections.section_name) from (select distinct x.year_number,x.section_name,x.semester_number from timetable_schedule_events e join timetable_schedule_event_sections es on es.event_id=e.id join academic_sections x on x.id=es.academic_section_id where e.version_id=v.id union select distinct x.year_number,x.section_name,x.semester_number from timetable_schedule_events e join timetable_schedule_elective_groups g on g.event_id=e.id join timetable_schedule_elective_group_sections gs on gs.group_id=g.id join academic_sections x on x.id=gs.academic_section_id where e.version_id=v.id) sections),'[]'::json) section_summary,
  (select count(*)::int from timetable_schedule_events e where e.version_id=v.id) event_count
  from timetable_schedule_versions v where v.department_id=$1 and ($2::text is null or v.academic_year=$2) and ($3::int is null or v.semester_number=$3 or ($5::int is not null and coalesce((v.settings_snapshot->'activeSemesters'->>$5)::int,v.semester_number)=$3))
   and ($4::uuid is null or v.handoff_submission_id=$4)
   and ($5::int is null or exists(select 1 from timetable_schedule_events e join timetable_schedule_event_sections es on es.event_id=e.id join academic_sections x on x.id=es.academic_section_id where e.version_id=v.id and x.year_number=$5))
  order by v.updated_at desc,v.version_number desc`,[departmentId,academicYear||null,sem,submissionId||null,yearNumber]);res.json({versions:versions.rows});
}));
timetableGeneratorRouter.post('/config/versions/:id([0-9a-fA-F-]{36})/save',safe(async(req,res)=>{
 const db=await pool.connect();try{await db.query('begin');const version=(await db.query('select id,department_id,status,updated_at from timetable_schedule_versions where id=$1 for update',[req.params.id])).rows[0];if(!version)throw Object.assign(new Error('Timetable version was not found.'),{status:404});await requireDepartment(req,version.department_id,db);if(version.status!=='draft')throw Object.assign(new Error('Only draft timetables can be saved from ReviewTable.'),{status:409});const saved=(await db.query("update timetable_schedule_versions set updated_at=now() where id=$1 returning updated_at",[version.id])).rows[0];await db.query('commit');res.json({saved:true,versionId:version.id,updatedAt:saved.updated_at});}catch(error){await db.query('rollback');throw error;}finally{db.release();}
}));
timetableGeneratorRouter.delete('/config/versions/:id([0-9a-fA-F-]{36})',safe(async(req,res)=>{
 const year=Number(req.query.year),semester=Number(req.query.semester);if(!Number.isInteger(year)||year<1||year>4||!Number.isInteger(semester)||semester<1||semester>8)throw Object.assign(new Error('Choose a year and semester to delete.'),{status:400});
 const db=await pool.connect();try{await db.query('begin');const version=(await db.query('select id,department_id,status from timetable_schedule_versions where id=$1 for update',[req.params.id])).rows[0];if(!version)throw Object.assign(new Error('Timetable version was not found.'),{status:404});await requireDepartment(req,version.department_id,db);const sections=(await db.query(`select distinct x.id from academic_sections x where x.year_number=$2 and x.semester_number=$3 and (exists(select 1 from timetable_schedule_event_sections es join timetable_schedule_events e on e.id=es.event_id where es.academic_section_id=x.id and e.version_id=$1) or exists(select 1 from timetable_schedule_elective_group_sections gs join timetable_schedule_elective_groups g on g.id=gs.group_id join timetable_schedule_events e on e.id=g.event_id where gs.academic_section_id=x.id and e.version_id=$1))`,[version.id,year,semester])).rows.map(row=>row.id);if(!sections.length)throw Object.assign(new Error('This timetable version does not contain that year and semester.'),{status:404});const affected=(await db.query(`select distinct e.id from timetable_schedule_events e where e.version_id=$1 and (exists(select 1 from timetable_schedule_event_sections es where es.event_id=e.id and es.academic_section_id=any($2::uuid[])) or exists(select 1 from timetable_schedule_elective_groups g join timetable_schedule_elective_group_sections gs on gs.group_id=g.id where g.event_id=e.id and gs.academic_section_id=any($2::uuid[])))`,[version.id,sections])).rows.map(row=>row.id);
  await db.query('delete from timetable where generated_version_id=$1 and academic_section_id=any($2::uuid[])',[version.id,sections]);await db.query("delete from timetable_reservations where source_type='schedule_event' and section_id=any($1::uuid[]) and source_id=any($2::uuid[])",[sections,affected]);await db.query('delete from timetable_schedule_locked_cells where version_id=$1 and academic_section_id=any($2::uuid[])',[version.id,sections]);await db.query('delete from timetable_schedule_event_sections where academic_section_id=any($1::uuid[]) and event_id=any($2::uuid[])',[sections,affected]);await db.query('delete from timetable_schedule_elective_group_sections where academic_section_id=any($1::uuid[]) and group_id in(select g.id from timetable_schedule_elective_groups g join timetable_schedule_events e on e.id=g.event_id where e.version_id=$2)',[sections,version.id]);await db.query('delete from timetable_schedule_elective_groups g where not exists(select 1 from timetable_schedule_elective_group_sections gs where gs.group_id=g.id) and g.event_id in(select id from timetable_schedule_events where version_id=$1)',[version.id]);await db.query('delete from timetable_schedule_locked_cells l where l.version_id=$1 and l.event_id=any($2::uuid[]) and not exists(select 1 from timetable_schedule_event_sections es where es.event_id=l.event_id) and not exists(select 1 from timetable_schedule_elective_groups g where g.event_id=l.event_id)',[version.id,affected]);await db.query('delete from timetable_schedule_events e where e.version_id=$1 and not exists(select 1 from timetable_schedule_event_sections es where es.event_id=e.id) and not exists(select 1 from timetable_schedule_elective_groups g where g.event_id=e.id)',[version.id]);await db.query("update room_allotments set status='out_of_date',updated_at=now() where section_ids && $1::uuid[]",[sections]);const remaining=await db.query('select 1 from timetable_schedule_events e where e.version_id=$1 and (exists(select 1 from timetable_schedule_event_sections es where es.event_id=e.id) or exists(select 1 from timetable_schedule_elective_groups g join timetable_schedule_elective_group_sections gs on gs.group_id=g.id where g.event_id=e.id)) limit 1',[version.id]);if(!remaining.rowCount){await db.query('update room_allotments set timetable_version_id=null where timetable_version_id=$1',[version.id]);await db.query('delete from timetable_schedule_versions where id=$1',[version.id]);}await db.query('commit');res.json({deleted:true,versionId:version.id,year,semester,removedSections:sections.length,wasPublished:version.status==='published'});
 }catch(error){await db.query('rollback');throw error;}finally{db.release();}
}));
timetableGeneratorRouter.get('/config/versions/:id([0-9a-fA-F-]{36})',safe(async(req,res)=>{
 const row=(await pool.query(`select * from timetable_schedule_versions where id=$1`,[req.params.id])).rows[0];if(!row)throw Object.assign(new Error('Timetable version was not found.'),{status:404});await requireDepartment(req,row.department_id);
 const events=await pool.query(`select e.*,coalesce((select json_agg(json_build_object('id',x.id,'name',x.section_name,'year',x.year_number,'semester',x.semester_number) order by x.section_name) from timetable_schedule_event_sections es join academic_sections x on x.id=es.academic_section_id where es.event_id=e.id),'[]'::json) sections,
  coalesce((select json_agg(json_build_object('id',f.id,'name',coalesce(to_jsonb(f)->>'full_name',u.full_name),'shortForm',f.short_form,'role',s.staff_role) order by s.staff_role,coalesce(to_jsonb(f)->>'full_name',u.full_name)) from timetable_schedule_event_staff s join faculty f on f.id=s.faculty_id left join users u on u.id=f.user_id where s.event_id=e.id),'[]'::json) staff,
  coalesce((select json_agg(json_build_object('id',c.id,'name',c.room_code,'role',r.room_role)) from timetable_schedule_event_rooms r join classrooms c on c.id=r.classroom_id where r.event_id=e.id),'[]'::json) rooms,
  coalesce((select json_agg(json_build_object('id',g.id,'key',g.group_key,'name',coalesce(ss.subject_name,g.group_name),'subjectId',g.semester_subject_id,'facultyId',g.faculty_id,
   'sections',(select coalesce(json_agg(json_build_object('id',x.id,'name',x.section_name)),'[]'::json) from timetable_schedule_elective_group_sections gs join academic_sections x on x.id=gs.academic_section_id where gs.group_id=g.id),
   'rooms',(select coalesce(json_agg(c.room_code),'[]'::json) from timetable_schedule_elective_group_rooms gr join classrooms c on c.id=gr.classroom_id where gr.group_id=g.id),
   'students',(select count(*)::int from timetable_schedule_elective_group_students st where st.group_id=g.id)) order by g.group_name) from timetable_schedule_elective_groups g left join semester_subjects ss on ss.id=g.semester_subject_id where g.event_id=e.id),'[]'::json) elective_groups,
  coalesce(subject_meta.subject_name,e.title) subject_name
  from timetable_schedule_events e left join semester_subjects subject_meta on subject_meta.id=e.semester_subject_id where e.version_id=$1 order by e.day_of_week,e.period_start,e.title`,[row.id]);for(const e of events.rows)e.locked=Boolean((await pool.query('select 1 from timetable_schedule_locked_cells where event_id=$1 limit 1',[e.id])).rowCount);res.json({version:row,events:events.rows});
}));
timetableGeneratorRouter.patch('/config/versions/:id([0-9a-fA-F-]{36})/events/:eventId([0-9a-fA-F-]{36})',safe(async(req,res)=>{
 const {day,period,locked,roomId:requestedRoomId}=req.body||{},roomIdProvided=Object.prototype.hasOwnProperty.call(req.body||{},'roomId');if(!Number.isInteger(day)||day<1||day>6||!Number.isInteger(period)||period<1||typeof locked!=='boolean'||roomIdProvided&&requestedRoomId!==null&&typeof requestedRoomId!=='string')throw Object.assign(new Error('Choose a valid day, period, lock state, and room.'),{status:400});
 const db=await pool.connect();try{await db.query('begin');const version=(await db.query('select * from timetable_schedule_versions where id=$1 for update',[req.params.id])).rows[0];if(!version)throw Object.assign(new Error('Timetable version was not found.'),{status:404});await requireDepartment(req,version.department_id,db);if(version.status!=='draft')throw Object.assign(new Error('Only draft timetable cells can be edited.'),{status:409});
  const e=(await db.query(`select e.*,coalesce(array_agg(distinct es.academic_section_id) filter(where es.academic_section_id is not null),'{}') section_ids from timetable_schedule_events e left join timetable_schedule_event_sections es on es.event_id=e.id where e.id=$1 and e.version_id=$2 group by e.id`,[req.params.eventId,version.id])).rows[0];if(!e)throw Object.assign(new Error('Timetable event was not found.'),{status:404});
  const roomId=roomIdProvided?requestedRoomId:e.room_id,task=(version.solver_input?.tasks||[]).find(item=>item.key===e.event_key),selectedRoom=roomId?(await db.query('select id,room_code,room_type,capacity from classrooms where id=$1 and active and not is_test',[roomId])).rows[0]:null;
  if(task?.type==='continuous'&&roomId)throw Object.assign(new Error('Continuous blocks use the section classroom and cannot be assigned a room.'),{status:409});
  if(roomId&&!selectedRoom)throw Object.assign(new Error('Choose an active room from the Rooms and Labs master list.'),{status:400});
  if(roomId&&task?.roomIds?.length&&!task.roomIds.includes(roomId))throw Object.assign(new Error(`${task.subjectName} can only use its allowed rooms. This room change is blocked.`),{status:409});
  if(roomId&&e.entry_type==='lab'&&!['lab','projects_lab'].includes(selectedRoom?.room_type))throw Object.assign(new Error('Labs can only be placed in an allowed lab or projects lab room.'),{status:409});
  if(roomId&&selectedRoom.capacity&&Number(task?.batchSize||0)>Number(selectedRoom.capacity))throw Object.assign(new Error(`${task?.subjectName||e.title} batch size exceeds ${selectedRoom.room_code}'s capacity.`),{status:409});
  if(roomId){const closed=(await db.query('select 1 from room_closed_slots where room_id=$1 and day_of_week=$2 and period_start<=$4 and period_end>=$3 limit 1',[roomId,day,period,period+Number(e.period_end-e.period_start)])).rowCount;if(closed)throw Object.assign(new Error('That room is closed during the selected periods.'),{status:409});if((version.solver_input?.blockedSlots||[]).some(slot=>slot.roomId===roomId&&Number(slot.day)===day&&Number(slot.period)>=period&&Number(slot.period)<period+Number(e.period_end-e.period_start+1)))throw Object.assign(new Error('That room is reserved by another published timetable in this period.'),{status:409});}
  const sections=await db.query('select id,year_number,periodsPerDay from (select x.id,x.year_number,(v.settings_snapshot->\'years\'->x.year_number::text->>\'periodsPerDay\')::int periodsPerDay from academic_sections x cross join timetable_schedule_versions v where x.id=any($1::uuid[]) and v.id=$2) q',[e.section_ids,version.id]);
  const maxPeriods=Math.min(...sections.rows.map(x=>x.periodsperday||12));if(period+Number(e.period_end-e.period_start)>maxPeriods||sections.rows.some(x=>!((version.settings_snapshot?.years?.[x.year_number]?.days)||[1,2,3,4,5,6]).includes(day)))throw Object.assign(new Error('That placement falls outside the class working days or periods.'),{status:409});
  if(e.entry_type==='lab'&&period!==1&&period!==Number(version.settings_snapshot?.years?.[sections.rows[0]?.year_number]?.lunchAfter||3)+1)throw Object.assign(new Error('A lab must stay inside the forenoon or afternoon.'),{status:409});
  if(e.entry_type==='continuous'){const lunch=Number(version.settings_snapshot?.years?.[sections.rows[0]?.year_number]?.lunchAfter||3),last=period+Number(e.period_end-e.period_start);if(period<=lunch&&last>lunch||period>lunch&&last>maxPeriods)throw Object.assign(new Error('A continuous block must stay entirely on one side of lunch.'),{status:409});}
  const all=(await db.query(`select e.id,e.event_key,e.day_of_week,e.period_start,e.period_end,
    coalesce(array_agg(distinct es.academic_section_id) filter(where es.academic_section_id is not null),'{}') sections,
    coalesce(array_agg(distinct st.faculty_id) filter(where st.faculty_id is not null),'{}') staff,
    coalesce(array_agg(distinct r.classroom_id) filter(where r.classroom_id is not null),'{}') rooms
    from timetable_schedule_events e left join timetable_schedule_event_sections es on es.event_id=e.id left join timetable_schedule_event_staff st on st.event_id=e.id left join timetable_schedule_event_rooms r on r.event_id=e.id where e.version_id=$1 group by e.id`,[version.id])).rows;
  const current={id:e.id,day,period,end:period+(e.period_end-e.period_start),sections:e.section_ids,staff:[],rooms:roomId?[roomId]:(await db.query('select classroom_id from timetable_schedule_event_rooms where event_id=$1',[e.id])).rows.map(x=>x.classroom_id)};const resource=(await db.query(`select coalesce(array_agg(distinct faculty_id),'{}') staff from timetable_schedule_event_staff where event_id=$1`,[e.id])).rows[0];current.staff=resource.staff;
  for(const other of all){if(other.id===e.id||Number(other.day_of_week)!==day)continue;const otherTask=(version.solver_input?.tasks||[]).find(item=>item.key===other.event_key);const otherLong=['lab','continuous'].includes(otherTask?.type),currentLong=['lab','continuous'].includes(task?.type);if(currentLong&&otherLong&&other.sections.some(x=>current.sections.includes(x)))throw Object.assign(new Error('A section can have at most one lab or continuous block per day.'),{status:409});if(!(period<Number(other.period_end)+1&&Number(other.period_start)<current.end+1))continue;if(other.sections.some(x=>current.sections.includes(x))||other.staff.some(x=>current.staff.includes(x))||other.rooms.some(x=>current.rooms.includes(x)))throw Object.assign(new Error('Conflict Detection found a class, teacher, or room clash in that period.'),{status:409});}
  const settings=version.settings_snapshot?.years?.[sections.rows[0]?.year_number]||{},start=periodClock(settings,period),end=periodEndClock(settings,period,Number(e.period_end-e.period_start+1));
  await db.query(`update timetable_schedule_events set day_of_week=$2,period_start=$3,period_end=$3::int+$4::int,room_id=$5,lab_id=(select id from labs where room_id=$5),metadata=metadata||$6::jsonb where id=$1`,[e.id,day,period,Number(e.period_end-e.period_start),roomId||null,JSON.stringify({startTime:start,endTime:end,roomId:roomId||null})]);
  if(roomIdProvided){await db.query('delete from timetable_schedule_event_rooms where event_id=$1',[e.id]);if(roomId)await db.query('insert into timetable_schedule_event_rooms(event_id,classroom_id,room_role) values($1,$2,$3)',[e.id,roomId,e.entry_type==='lab'?'lab':'classroom']);}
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
   for(const item of groups.rows){const subjectId=item.subject_id||event.subject_id,facultyId=item.faculty_id||event.main_faculty_id,roomId=item.classroom_id||event.roomid;if(!subjectId||!facultyId||!roomId||!event.starttime||!event.endtime)continue;const r=await db.query(`insert into timetable(subject_id,faculty_id,classroom_id,lab_id,academic_section_id,day_of_week,start_time,end_time,academic_year,entry_type,status,generated_version_id,published_at,published_by) values($1,$2,$3,(select id from labs where room_id=$3),$4,$5,$6::time,$7::time,$8,$9,'published',$10,now(),$11) returning id`,[subjectId,facultyId,roomId,item.academic_section_id,event.day_of_week,event.starttime,event.endtime,version.academic_year,event.entry_type==='lab'?'lab':'class',version.id,req.user.sub]);inserted.push(r.rows[0].id);}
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
