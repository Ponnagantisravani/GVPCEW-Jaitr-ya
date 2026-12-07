import {Router} from '../utils/router.js';
import {pool} from '../config/db.js';
import {requireAuth,allowRoles} from '../middleware/auth.js';
import {academicAccess,requireDepartment} from '../services/academicAccess.js';

export const labSetupRouter=Router();
labSetupRouter.use(requireAuth,allowRoles('academic_coordinator','admin'));
let customCourseColumnReady;
async function ensureCustomCourseColumn(){
 if(!customCourseColumnReady)customCourseColumnReady=(async()=>{
  await pool.query('ALTER TABLE lab_courses ADD COLUMN IF NOT EXISTS custom_course_name text');
  await pool.query('ALTER TABLE lab_courses ADD COLUMN IF NOT EXISTS periods_per_week integer NOT NULL DEFAULT 1 CHECK(periods_per_week BETWEEN 1 AND 4)');
  await pool.query('ALTER TABLE labs ADD COLUMN IF NOT EXISTS rooms_count integer NOT NULL DEFAULT 1 CHECK(rooms_count BETWEEN 1 AND 100)');
  await pool.query('ALTER TABLE labs ADD COLUMN IF NOT EXISTS year_numbers integer[] NOT NULL DEFAULT ARRAY[1,2,3,4]');
  await pool.query(`CREATE TABLE IF NOT EXISTS lab_course_exclusions (department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,program text NOT NULL,academic_year text NOT NULL,lab_id uuid NOT NULL REFERENCES labs(id) ON DELETE CASCADE,course_code text NOT NULL,year_number integer NOT NULL,semester_number integer NOT NULL,sections text[] NOT NULL DEFAULT ARRAY[]::text[],periods_per_week integer NOT NULL DEFAULT 1 CHECK(periods_per_week BETWEEN 1 AND 4),PRIMARY KEY(department_id,program,academic_year,lab_id,course_code,year_number,semester_number))`);
  await pool.query('ALTER TABLE lab_course_exclusions ADD COLUMN IF NOT EXISTS sections text[] NOT NULL DEFAULT ARRAY[]::text[]');
  await pool.query('ALTER TABLE lab_course_exclusions ADD COLUMN IF NOT EXISTS periods_per_week integer NOT NULL DEFAULT 1 CHECK(periods_per_week BETWEEN 1 AND 4)');
  // The Lab setup stepper now stores three-period blocks per section, rather
  // than raw lab contact periods. Existing three-period values represented one
  // lab block in the generator, so normalize them once to the new value of 1.
  await pool.query('UPDATE lab_courses SET periods_per_week=1 WHERE periods_per_week=3');
  await pool.query('UPDATE lab_course_exclusions SET periods_per_week=1 WHERE periods_per_week=3');
 })().catch(error=>{customCourseColumnReady=null;throw error;});
 await customCourseColumnReady;
}

labSetupRouter.get('/',async(req,res)=>{
 const access=await academicAccess(req),departmentId=req.query.departmentId,program=req.query.program||'B.Tech',academicYear=req.query.academicYear||'';
 if(!departmentId)return res.status(400).json({message:'Choose a department to open Lab setup.'});await requireDepartment(req,departmentId);await ensureCustomCourseColumn();
 const [labs,closed,assignments,syllabus,sheet,active,allowed]=await Promise.all([
  pool.query(`select l.id,l.room_id,l.name,l.type,l.seats,l.department_id,c.active from labs l join classrooms c on c.id=l.room_id where c.active and not c.is_test and (l.department_id is null or $1 or l.department_id=any($2::uuid[])) order by l.name`,[access.institutionWide,access.departmentIds]),
  pool.query(`select s.lab_id,s.day,s.half_day,s.note from lab_closed_slots s join labs l on l.id=s.lab_id where l.department_id is null or l.department_id=$1`,[departmentId]),
  pool.query(`select lab_id,course_code,year_number,semester_number,academic_year,sections,custom_course_name,periods_per_week from lab_courses where department_id=$1 and program=$2 order by course_code,academic_year,year_number,semester_number`,[departmentId,program]),
  pool.query(`select distinct on (ss.year,ss.semester,ss.subject_code) ss.year,ss.semester,ss.subject_code,ss.subject_name,ss.type,ss.periods_per_week from syllabus_structures s join semester_subjects ss on ss.structure_id=s.id where s.department_id=$1 and s.program=$2 and s.status='confirmed' order by ss.year,ss.semester,ss.subject_code,s.confirmed_at desc nulls last,s.created_at desc`,[departmentId,program]),
  pool.query('select data from coordinator_assignment_sheets where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear]),
  pool.query('select year_number,semester_number from timetable_active_semesters where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear]),
  pool.query('select subject_code,array_agg(room_id order by room_id) room_ids from subject_allowed_rooms where department_id=$1 group by subject_code',[departmentId])
 ]);
 const assignmentsForScope=assignments.rows.filter(row=>row.academic_year===academicYear).map(row=>{const sheetYear=(row.custom_course_name||'').trim().toLowerCase();const subject=(sheet.rows[0]?.data?.years||[]).flatMap(year=>(year.semesters||[]).flatMap(term=>(term.subjects||[]).map(item=>({year:Number(year.year),semester:Number(term.semester),code:item.code,name:item.name})))).find(item=>item.code===row.course_code&&item.year===Number(row.year_number)&&item.semester===Number(row.semester_number));return {...row,subject_name:row.custom_course_name||subject?.name||row.course_code};});
 const latest=(await pool.query(`select id from timetable_schedule_versions where department_id=$1 and academic_year=$2 and status in ('draft','published') order by created_at desc limit 1`,[departmentId,academicYear])).rows[0];
 const events=latest?(await pool.query(`select e.id,e.title,e.day_of_week,e.period_start,e.period_end,e.room_id,e.metadata,
   coalesce(array_agg(distinct x.section_name) filter(where x.section_name is not null),'{}') sections
   from timetable_schedule_events e left join timetable_schedule_event_sections es on es.event_id=e.id left join academic_sections x on x.id=es.academic_section_id
   where e.version_id=$1 and e.entry_type='lab' group by e.id order by e.day_of_week,e.period_start`,[latest.id])).rows:[];
 const exclusions=(await pool.query('select lab_id,course_code,year_number,semester_number,sections,periods_per_week from lab_course_exclusions where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear])).rows;
 const role=req.user.activeRole||req.user.role,canEdit=role==='academic_coordinator';
 res.json({labs:labs.rows,closedSlots:closed.rows,assignments:assignmentsForScope,exclusions,syllabusCourses:syllabus.rows,sheetData:sheet.rows[0]?.data||null,activeSemesters:Object.fromEntries(active.rows.map(row=>[row.year_number,row.semester_number])),allowedRooms:Object.fromEntries(allowed.rows.map(row=>[row.subject_code,row.room_ids])),events,canEdit});
});

labSetupRouter.put('/courses',allowRoles('academic_coordinator'),async(req,res)=>{
 const {departmentId,program='B.Tech',academicYear,courses=[],exclusions=[]}=req.body||{};if(!Array.isArray(courses)||courses.length>1000||!Array.isArray(exclusions)||exclusions.length>1000||!academicYear)return res.status(400).json({message:'Provide the academic year and a valid course list.'});await requireDepartment(req,departmentId);await ensureCustomCourseColumn();
 const db=await pool.connect();try{await db.query('begin');
  const oldCodes=(await db.query('select distinct course_code from lab_courses where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear])).rows.map(row=>row.course_code);
  await db.query('delete from lab_course_exclusions where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear]);
  for(const item of exclusions){if(!item.labId||!item.courseCode)continue;await db.query('insert into lab_course_exclusions(department_id,program,academic_year,lab_id,course_code,year_number,semester_number,sections,periods_per_week) values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing',[departmentId,program,academicYear,item.labId,String(item.courseCode),Number(item.year),Number(item.semester),item.sections||[],Math.max(1,Math.min(4,Number(item.periodsPerWeek)||1))]);}
  await db.query('delete from lab_courses where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear]);
  const grouped=new Map();for(const item of courses){const courseCode=String(item.courseCode||'').trim(),labId=String(item.labId||''),year=Number(item.year),semester=Number(item.semester),subjectName=String(item.subjectName||'').trim(),sections=[...new Set((item.sections||[]).map(String).filter(x=>/^[A-Z]{1,2}$/.test(x)))],periods=Math.max(1,Math.min(4,Number(item.periodsPerWeek)||1));if(!courseCode||!labId||year<1||year>4||semester<1||semester>8)throw Object.assign(new Error('Each lab course needs a course code, lab, year, and semester.'),{status:400});const key=[labId,courseCode,year,semester].join('|'),previous=grouped.get(key);grouped.set(key,{labId,courseCode,year,semester,subjectName:subjectName||previous?.subjectName||'',periods,sections:[...new Set([...(previous?.sections||[]),...sections])]});}
  const labIds=[...new Set([...grouped.values()].map(x=>x.labId))];if(labIds.length){const valid=(await db.query("select id from labs where id=any($1::uuid[]) and (department_id is null or department_id=$2)",[labIds,departmentId])).rows;if(valid.length!==labIds.length)throw Object.assign(new Error('Choose labs from this department’s Lab setup list.'),{status:400});}
  for(const row of grouped.values()){const exists=await db.query(`select 1 where exists(select 1 from syllabus_structures s join semester_subjects ss on ss.structure_id=s.id where s.department_id=$1 and s.program=$2 and ss.subject_code=$3 and ss.year=$4 and ss.semester=$5 and lower(trim(ss.type)) in ('lab','skill','project','projects_lab')) or exists(select 1 from coordinator_assignment_sheets c,jsonb_array_elements(c.data->'years') y,jsonb_array_elements(y->'semesters') t,jsonb_array_elements(t->'subjects') sj where c.department_id=$1 and c.program=$2 and c.academic_year=$6 and upper(trim(sj->>'code'))=upper(trim($3)) and (y->>'year')::int=$4 and (t->>'semester')::int=$5 and lower(trim(sj->>'type')) in ('lab','skill','project','projects_lab'))`,[departmentId,program,row.courseCode,row.year,row.semester,academicYear]);if(!exists.rowCount&&!row.subjectName)throw Object.assign(new Error(`${row.courseCode} is not a lab course in the HOD Assignment Sheet for Year ${row.year} Semester ${row.semester}.`),{status:400});const savedSubjectName=row.subjectName||null;await db.query(`insert into lab_courses(lab_id,department_id,program,academic_year,course_code,year_number,semester_number,sections,updated_by,custom_course_name,periods_per_week) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[row.labId,departmentId,program,academicYear,row.courseCode,row.year,row.semester,row.sections,req.user.sub,savedSubjectName,row.periods]);}
  const codes=[...new Set([...oldCodes,...[...grouped.values()].map(x=>x.courseCode)])];for(const code of codes){const roomIds=(await db.query('select distinct l.room_id from lab_courses x join labs l on l.id=x.lab_id where x.department_id=$1 and x.program=$2 and x.course_code=$3',[departmentId,program,code])).rows.map(row=>row.room_id);await db.query('delete from subject_allowed_rooms where department_id=$1 and subject_code=$2',[departmentId,code]);for(const id of roomIds)await db.query('insert into subject_allowed_rooms(department_id,subject_code,room_id) values($1,$2,$3) on conflict do nothing',[departmentId,code,id]);}
  await db.query('commit');res.json({saved:grouped.size});
 }catch(e){await db.query('rollback');throw e;}finally{db.release();}
});

async function saveClosedSlots(db,labId,roomId,slots){
 if(!Array.isArray(slots)||slots.some(slot=>!Number.isInteger(Number(slot.day))||Number(slot.day)<1||Number(slot.day)>6||!['forenoon','afternoon'].includes(slot.halfDay)))throw Object.assign(new Error('Choose a weekday and half-day for every closed slot.'),{status:400});
 await db.query('delete from lab_closed_slots where lab_id=$1',[labId]);await db.query('delete from room_closed_slots where room_id=$1',[roomId]);
 for(const slot of slots){const day=Number(slot.day),half=slot.halfDay,note=String(slot.note||'').trim();await db.query('insert into lab_closed_slots(lab_id,day,half_day,note) values($1,$2,$3,$4) on conflict(lab_id,day,half_day) do update set note=excluded.note',[labId,day,half,note]);await db.query('insert into room_closed_slots(room_id,day_of_week,period_start,period_end,note) values($1,$2,$3,$4,$5)',[roomId,day,half==='forenoon'?1:4,half==='forenoon'?3:7,note]);}
}

labSetupRouter.post('/labs',allowRoles('academic_coordinator'),async(req,res)=>{
 const {name,type='lab',seats=null,rooms=1,years=[1,2,3,4],departmentId=null,closedSlots=[]}=req.body||{};if(typeof name!=='string'||!name.trim()||!['lab','projects_lab'].includes(type)||seats!==null&&(!Number.isInteger(Number(seats))||Number(seats)<1||Number(seats)>5000)||!Number.isInteger(Number(rooms))||Number(rooms)<1||Number(rooms)>100||!Array.isArray(years)||years.some(year=>!Number.isInteger(Number(year))||Number(year)<1||Number(year)>4))return res.status(400).json({message:'Enter a lab name, years, room count, and valid seat count.'});if(departmentId)await requireDepartment(req,departmentId);
 const db=await pool.connect();try{await db.query('begin');const room=(await db.query(`insert into classrooms(room_code,room_name,building_name,active,room_type,is_test,capacity,department_id) values($1,$1,'Academic Block',true,$2,false,$3,$4) returning id`,[name.trim(),type,seats===null?null:Number(seats),departmentId])).rows[0];const lab=(await db.query('insert into labs(room_id,name,type,seats,department_id,rooms_count,year_numbers) values($1,$2,$3,$4,$5,$6,$7) returning *',[room.id,name.trim(),type,seats===null?null:Number(seats),departmentId,Number(rooms),[...new Set(years.map(Number))]])).rows[0];await saveClosedSlots(db,lab.id,room.id,closedSlots);await db.query('commit');res.status(201).json({lab:{...lab,room_id:room.id,active:true}});}catch(e){await db.query('rollback');if(e.code==='23505')return res.status(409).json({message:'A lab with that name already exists.'});throw e;}finally{db.release();}
});

labSetupRouter.patch('/labs/:id',allowRoles('academic_coordinator'),async(req,res)=>{
 const {name,type,seats=null,rooms=1,years=[1,2,3,4],departmentId=null,closedSlots=[]}=req.body||{};if(typeof name!=='string'||!name.trim()||!['lab','projects_lab'].includes(type)||seats!==null&&(!Number.isInteger(Number(seats))||Number(seats)<1||Number(seats)>5000)||!Number.isInteger(Number(rooms))||Number(rooms)<1||Number(rooms)>100||!Array.isArray(years)||years.some(year=>!Number.isInteger(Number(year))||Number(year)<1||Number(year)>4))return res.status(400).json({message:'Enter a lab name, years, room count, and valid seat count.'});if(departmentId)await requireDepartment(req,departmentId);
 const db=await pool.connect();try{await db.query('begin');const lab=(await db.query('update labs set name=$2,type=$3,seats=$4,department_id=$5,rooms_count=$6,year_numbers=$7,updated_at=now() where id=$1 returning *',[req.params.id,name.trim(),type,seats===null?null:Number(seats),departmentId,Number(rooms),[...new Set(years.map(Number))]])).rows[0];if(!lab)throw Object.assign(new Error('Lab not found.'),{status:404});await db.query('update classrooms set room_code=$2,room_name=$2,room_type=$3,capacity=$4,department_id=$5 where id=$1',[lab.room_id,name.trim(),type,lab.seats,departmentId]);await saveClosedSlots(db,lab.id,lab.room_id,closedSlots);await db.query('commit');res.json({lab:{...lab,active:true}});}catch(e){await db.query('rollback');if(e.code==='23505')return res.status(409).json({message:'A lab with that name already exists.'});throw e;}finally{db.release();}
});

labSetupRouter.delete('/labs/:id',allowRoles('academic_coordinator'),async(req,res)=>{
 const room=(await pool.query('select room_id,department_id from labs where id=$1',[req.params.id])).rows[0];if(!room)return res.status(404).json({message:'Lab not found.'});await requireDepartment(req,room.department_id);
 const used=(await pool.query(`select exists(select 1 from lab_courses where lab_id=$1) or exists(select 1 from subject_allowed_rooms where room_id=$2) or exists(select 1 from timetable_schedule_events where room_id=$2) or exists(select 1 from timetable_schedule_event_rooms where classroom_id=$2) or exists(select 1 from timetable where classroom_id=$2) as used`,[req.params.id,room.room_id])).rows[0]?.used;
 if(used)return res.status(409).json({message:'This lab has assigned courses or timetable use. Remove those assignments before deleting it.'});await pool.query('delete from classrooms where id=$1',[room.room_id]);res.json({deleted:true});
});
