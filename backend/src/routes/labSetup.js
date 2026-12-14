import {Router} from '../utils/router.js';
import {pool} from '../config/db.js';
import {requireAuth,allowRoles} from '../middleware/auth.js';
import {academicAccess,requireDepartment} from '../services/academicAccess.js';
import {isBatchAcademicYear,normalizeTerm,resolveBatchesForTerm} from '../services/timetableBatchTerm.js';

export const labSetupRouter=Router();
labSetupRouter.use(requireAuth,allowRoles('academic_coordinator','admin'));
let customCourseColumnReady;
async function ensureCustomCourseColumn(){
 if(!customCourseColumnReady)customCourseColumnReady=(async()=>{
  await pool.query('ALTER TABLE lab_courses ADD COLUMN IF NOT EXISTS custom_course_name text');
  await pool.query('ALTER TABLE lab_courses ADD COLUMN IF NOT EXISTS periods_per_week integer NOT NULL DEFAULT 1 CHECK(periods_per_week BETWEEN 1 AND 4)');
  // A course is assigned to a venue pool, not to a fabricated physical lab
  // row. Keep lab_id nullable for new pool-based assignments; legacy rows
  // continue to reference their physical lab.
  await pool.query('ALTER TABLE lab_courses ALTER COLUMN lab_id DROP NOT NULL');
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

// Stable, generator-facing contract: course requirements and pool members are
// returned as IDs plus display data; existing published schedules are only read.
labSetupRouter.get('/generator-inputs',async(req,res)=>{
 const {departmentId,program='B.Tech CSE',academicYear,year,semester}=req.query;
 const y=Number(year),sem=Number(semester);
 if(!departmentId||!academicYear||!Number.isInteger(y)||y<1||y>4||!Number.isInteger(sem)||sem<1||sem>8)
  return res.status(400).json({message:'Choose a department, academic year, year of study, and semester.'});
 await requireDepartment(req,departmentId);
 const courses=(await pool.query(`select lc.id course_id,lc.course_code,coalesce(lc.custom_course_name,ss.subject_name,lc.course_code) course_name,
    lc.department_id,lc.program,lc.academic_year,lc.year_number,lc.semester_number,lc.sections,
    coalesce(lcr.blocks_per_section_per_week,lc.periods_per_week,1) blocks_per_section_per_week,
    lcr.main_pool_id,lcr.alternate_pool_id,lcr.alternate_max_sections,lcr.mode,lcr.locked,lcr.section_pool_overrides,
    main.name main_pool_name,main.room_ids main_room_ids,main.room_numbers main_room_numbers,main.block main_block,main.seats main_seats,main.sections_at_time main_sections_at_time,
    backup.name backup_pool_name,backup.room_ids backup_room_ids,backup.room_numbers backup_room_numbers,backup.block backup_block,backup.seats backup_seats
   from lab_courses lc left join lab_course_rooms lcr on lcr.course_id=lc.id
   left join lab_pools main on main.id=lcr.main_pool_id left join lab_pools backup on backup.id=lcr.alternate_pool_id
   left join lateral(select ss.subject_name from syllabus_structures st join semester_subjects ss on ss.structure_id=st.id
    where st.department_id=lc.department_id and st.program=lc.program and ss.subject_code=lc.course_code and ss.year=lc.year_number and ss.semester=lc.semester_number
    order by st.confirmed_at desc nulls last,st.created_at desc limit 1) ss on true
   where lc.department_id=$1 and lc.program=$2 and lc.academic_year=$3 and lc.year_number=$4 and lc.semester_number=$5
   order by course_name,lc.course_code`,[departmentId,program,academicYear,y,sem])).rows;
 const usedPoolIds=[...new Set(courses.flatMap(row=>[row.main_pool_id,row.alternate_pool_id].filter(Boolean)))];
 const pools=usedPoolIds.length?(await pool.query('select * from lab_pools where id=any($1::uuid[]) order by name',[usedPoolIds])).rows:[];
 const roomIds=[...new Set(pools.flatMap(item=>item.room_ids||[]))];
 const rooms=roomIds.length?(await pool.query(`select id,room_code,coalesce(room_number,room_code) room_number,coalesce(block,building_name) block,
   room_type type,coalesce(seats,capacity) seats,active from classrooms where id=any($1::uuid[]) order by room_code`,[roomIds])).rows:[];
 const [closedSlots,labClosedSlots,publishedBookings,sectionClassrooms]=await Promise.all([
  roomIds.length?pool.query('select room_id,day_of_week,period_start,period_end,note from room_closed_slots where room_id=any($1::uuid[]) order by room_id,day_of_week,period_start',[roomIds]):{rows:[]},
  roomIds.length?pool.query(`select l.room_id,c.room_code,lcs.day,lcs.half_day,lcs.note from lab_closed_slots lcs join labs l on l.id=lcs.lab_id join classrooms c on c.id=l.room_id where l.room_id=any($1::uuid[]) order by l.room_id,lcs.day,lcs.half_day`,[roomIds]):{rows:[]},
  roomIds.length?pool.query(`select distinct t.id,t.classroom_id room_id,c.room_code,t.day_of_week,t.start_time,t.end_time,t.entry_type,
    s.id section_id,s.section_name,s.year_number,s.semester_number,s.academic_year,coalesce(su.name,su.code) course_name,
    coalesce(f.full_name,u.full_name) faculty_name,t.published_at
    from timetable t join classrooms c on c.id=t.classroom_id left join academic_sections s on s.id=t.academic_section_id
    left join subjects su on su.id=t.subject_id left join faculty f on f.id=t.faculty_id left join users u on u.id=f.user_id
    where t.status='published' and t.classroom_id=any($1::uuid[])
     and not coalesce((s.department_id=$2 and s.academic_year=$3 and s.year_number=$4 and s.semester_number=$5),false)
    order by t.classroom_id,t.day_of_week,t.start_time`,[roomIds,departmentId,academicYear,y,sem]):{rows:[]},
  pool.query(`select x.id section_id,x.year_number,x.section_name,x.academic_year,
    coalesce(h.room_id,yr.classroom_id) classroom_id,coalesce(h.batch_size,60) seats
    from academic_sections x left join section_home_rooms h on h.department_id=x.department_id and h.program=$2
     and h.academic_year=x.academic_year and h.year_number=x.year_number and h.section_name=x.section_name
    left join room_pool_classes pc on pc.academic_section_id=x.id left join room_year_pools yr on yr.year_number=x.year_number
     and yr.classroom_id=pc.preferred_room_id
    where x.department_id=$1 and x.academic_year=$3 and x.year_number=$4 and x.semester_number=$5 order by x.section_name`,[departmentId,program,academicYear,y,sem])
 ]);
 const versionedBookings=roomIds.length?(await pool.query(`select distinct e.id,e.title,e.day_of_week,e.period_start,e.period_end,
   coalesce(e.room_id,er.classroom_id) room_id,c.room_code,coalesce(array_agg(distinct s.section_name) filter(where s.section_name is not null),'{}') sections,
   coalesce(array_agg(distinct u.full_name) filter(where u.full_name is not null),'{}') faculty_names,
   v.department_id,v.academic_year,v.semester_number
   from timetable_schedule_events e join timetable_schedule_versions v on v.id=e.version_id and v.status='published'
   left join timetable_schedule_event_rooms er on er.event_id=e.id left join classrooms c on c.id=coalesce(e.room_id,er.classroom_id)
   left join timetable_schedule_event_sections es on es.event_id=e.id left join academic_sections s on s.id=es.academic_section_id
   left join timetable_schedule_event_staff st on st.event_id=e.id left join faculty f on f.id=st.faculty_id left join users u on u.id=f.user_id
   where coalesce(e.room_id,er.classroom_id)=any($1::uuid[]) and e.entry_type='lab'
    and not coalesce((s.department_id=$2 and s.academic_year=$3 and s.year_number=$4 and s.semester_number=$5),false)
   group by e.id,er.classroom_id,c.room_code,v.department_id,v.academic_year,v.semester_number
   order by room_id,e.day_of_week,e.period_start`,[roomIds,departmentId,academicYear,y,sem])).rows:[];
 res.json({departmentId,program,academicYear,year:y,semester:sem,courses,pools,rooms,roomAvailability:{closedSlots:closedSlots.rows,labClosedSlots:labClosedSlots.rows,publishedBookings:publishedBookings.rows,versionedBookings},sectionClassrooms:sectionClassrooms.rows});
});

labSetupRouter.get('/',async(req,res)=>{
 const access=await academicAccess(req),departmentId=req.query.departmentId,program=req.query.program||'B.Tech',academicYear=req.query.academicYear||'',calendarYear=req.query.calendarYear||'2026-2027',termParam=req.query.term||'';
 if(!departmentId)return res.status(400).json({message:'Choose a department to open Lab setup.'});await requireDepartment(req,departmentId);await ensureCustomCourseColumn();
 const [labs,closed,assignments,syllabus,allSheetsRes,active,allowed]=await Promise.all([
  pool.query(`select l.id,l.room_id,l.name,l.type,coalesce(l.seats,c.seats,c.capacity) seats,l.rooms_count,l.department_id,c.room_number,c.block,c.active from labs l join classrooms c on c.id=l.room_id where c.active and not c.is_test and (l.department_id is null or $1 or l.department_id=any($2::uuid[])) order by l.name`,[access.institutionWide,access.departmentIds]),
  pool.query(`select s.lab_id,s.day,s.half_day,s.note from lab_closed_slots s join labs l on l.id=s.lab_id where l.department_id is null or l.department_id=$1`,[departmentId]),
  pool.query(`select lc.id course_id,lc.lab_id,lc.course_code,lc.year_number,lc.semester_number,lc.academic_year,lc.sections,lc.custom_course_name,lc.periods_per_week,
    lcr.main_pool_id,lcr.alternate_pool_id,lcr.alternate_max_sections,lcr.locked,lcr.mode,lcr.blocks_per_section_per_week,lcr.section_pool_overrides
    from lab_courses lc left join lab_course_rooms lcr on lcr.course_id=lc.id
    where lc.department_id=$1 and (lc.program=$2 or lc.program like $2||'%' or $2 like lc.program||'%') order by lc.course_code,lc.academic_year,lc.year_number,lc.semester_number`,[departmentId,program]),
  pool.query(`select distinct on (ss.year,ss.semester,ss.subject_code) ss.year,ss.semester,ss.subject_code,ss.subject_name,ss.type,ss.periods_per_week from syllabus_structures s join semester_subjects ss on ss.structure_id=s.id where s.department_id=$1 and s.program=$2 and s.status='confirmed' order by ss.year,ss.semester,ss.subject_code,s.confirmed_at desc nulls last,s.created_at desc`,[departmentId,program]),
  pool.query(`select * from coordinator_assignment_sheets where department_id=$1 and (program=$2 or program like $2||'%' or $2 like program||'%') order by (program=$2) desc,updated_at desc`,[departmentId,program]),
  pool.query('select year_number,semester_number from timetable_active_semesters where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear]),
  pool.query('select subject_code,array_agg(room_id order by room_id) room_ids from subject_allowed_rooms where department_id=$1 group by subject_code',[departmentId])
 ]);
 const exactSheet=allSheetsRes.rows.find(r=>!academicYear||r.academic_year===academicYear)||allSheetsRes.rows[0]||null;
 const storedActiveMap=Object.fromEntries(active.rows.map(row=>[row.year_number,row.semester_number]));
 const effectiveCalendarYear=isBatchAcademicYear(academicYear)?calendarYear:(academicYear||calendarYear);
 const inferredTerm=termParam?normalizeTerm(termParam):(()=>{
  const vals=Object.values(storedActiveMap).map(Number).filter(Boolean);
  if(vals.length&&vals.every(s=>s%2===0))return 'even';
  return 'odd';
 })();
 const batchInfo=resolveBatchesForTerm({sheets:allSheetsRes.rows,academicYear:effectiveCalendarYear,term:inferredTerm});
 const activeSemesters={...storedActiveMap,...(termParam||Object.keys(batchInfo.activeSemesters).length?batchInfo.activeSemesters:{})};
 const effectiveScopeYears=[...new Set([academicYear,effectiveCalendarYear,...allSheetsRes.rows.map(s=>s.academic_year)].filter(Boolean))];
 const assignmentsForScope=assignments.rows.filter(row=>!academicYear||row.academic_year===academicYear||effectiveScopeYears.includes(row.academic_year)).map(row=>{const subject=(exactSheet?.data?.years||[]).flatMap(year=>(year.semesters||[]).flatMap(term=>(term.subjects||[]).map(item=>({year:Number(year.year),semester:Number(term.semester),code:item.code,name:item.name})))).find(item=>item.code===row.course_code&&item.year===Number(row.year_number)&&item.semester===Number(row.semester_number));return {...row,subject_name:row.custom_course_name||subject?.name||row.course_code};});
 const pools=(await pool.query('select * from lab_pools where active order by name')).rows;
 const sectionClassrooms=(await pool.query(`select x.id section_id,x.department_id,x.academic_year,x.year_number,x.section_name,h.room_id classroom_id,h.batch_size
  from academic_sections x left join section_home_rooms h on h.department_id=x.department_id and h.program=$2 and h.academic_year=x.academic_year and h.year_number=x.year_number and h.section_name=x.section_name
  where x.department_id=$1 and (x.academic_year=$3 or x.academic_year=$4) order by x.year_number,x.section_name`,[departmentId,program,effectiveCalendarYear,academicYear])).rows;
 const latest=(await pool.query(`select id from timetable_schedule_versions where department_id=$1 and (academic_year=$2 or academic_year=$3) and status='draft' order by updated_at desc,created_at desc limit 1`,[departmentId,effectiveCalendarYear,academicYear])).rows[0];
 const events=latest?(await pool.query(`select e.id,e.title,e.day_of_week,e.period_start,e.period_end,coalesce(e.room_id,er.classroom_id) room_id,e.metadata,
   coalesce(array_agg(distinct x.section_name) filter(where x.section_name is not null),'{}') sections,
   coalesce(array_agg(distinct u.full_name) filter(where u.full_name is not null),'{}') faculty_names,
   coalesce(array_agg(distinct c.room_code) filter(where c.room_code is not null),'{}') room_numbers
   from timetable_schedule_events e left join timetable_schedule_event_sections es on es.event_id=e.id left join academic_sections x on x.id=es.academic_section_id
   left join timetable_schedule_event_staff st on st.event_id=e.id left join faculty f on f.id=st.faculty_id left join users u on u.id=f.user_id
   left join timetable_schedule_event_rooms er on er.event_id=e.id left join classrooms c on c.id=coalesce(e.room_id,er.classroom_id)
   where e.version_id=$1 and e.entry_type='lab' group by e.id order by e.day_of_week,e.period_start`,[latest.id])).rows:[];
 const exclusions=(await pool.query('select lab_id,course_code,year_number,semester_number,sections,periods_per_week from lab_course_exclusions where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear])).rows;
 const role=req.user.activeRole||req.user.role,canEdit=role==='academic_coordinator';
 res.json({labs:labs.rows,pools,closedSlots:closed.rows,assignments:assignmentsForScope,exclusions,syllabusCourses:syllabus.rows,sheetData:exactSheet?.data||null,activeSemesters,batches:batchInfo.batches.map(({subjects:_,sheetSections:_s,...rest})=>rest),term:inferredTerm,calendarAcademicYear:effectiveCalendarYear,allowedRooms:Object.fromEntries(allowed.rows.map(row=>[row.subject_code,row.room_ids])),sectionClassrooms,events,canEdit});
});

labSetupRouter.put('/courses',allowRoles('academic_coordinator'),async(req,res)=>{
 const {departmentId,program='B.Tech',academicYear,courses=[],exclusions=[],poolSettings=null}=req.body||{};if(!Array.isArray(courses)||courses.length>1000||!Array.isArray(exclusions)||exclusions.length>1000||!academicYear)return res.status(400).json({message:'Provide the academic year and a valid course list.'});await requireDepartment(req,departmentId);await ensureCustomCourseColumn();
 const db=await pool.connect();try{await db.query('begin');
  const oldCodes=(await db.query('select distinct course_code from lab_courses where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear])).rows.map(row=>row.course_code);
  await db.query('delete from lab_course_exclusions where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear]);
  if(poolSettings){const poolId=String(poolSettings.id||''),block=String(poolSettings.block||'').trim(),seats=poolSettings.seats==null||poolSettings.seats===''?null:Number(poolSettings.seats),sectionsAtTime=Number(poolSettings.sectionsAtTime||1);if(!poolId||block.length>80||seats!==null&&(!Number.isInteger(seats)||seats<1||seats>5000)||!Number.isInteger(sectionsAtTime)||sectionsAtTime<1||sectionsAtTime>100)throw Object.assign(new Error('Enter a valid lab block, seat count, and sections-at-a-time value.'),{status:400});const updated=await db.query('update lab_venues set block=$2,seats=$3,sections_at_time=$4,used_together=$5 where id=$1 and active returning id',[poolId,block||null,seats,sectionsAtTime,Boolean(poolSettings.usedTogether)]);if(!updated.rowCount)throw Object.assign(new Error('The selected lab pair is no longer available.'),{status:404});}
  for(const item of exclusions){if(!item.labId||!item.courseCode)continue;await db.query('insert into lab_course_exclusions(department_id,program,academic_year,lab_id,course_code,year_number,semester_number,sections,periods_per_week) values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing',[departmentId,program,academicYear,item.labId,String(item.courseCode),Number(item.year),Number(item.semester),item.sections||[],Math.max(1,Math.min(4,Number(item.periodsPerWeek)||1))]);}
  await db.query('delete from lab_courses where department_id=$1 and program=$2 and academic_year=$3',[departmentId,program,academicYear]);
  const grouped=new Map();for(const item of courses){const courseCode=String(item.courseCode||'').trim(),labId=item.labId?String(item.labId):null,year=Number(item.year),semester=Number(item.semester),subjectName=String(item.subjectName||'').trim(),sections=[...new Set((item.sections||[]).map(value=>String(value).trim()).filter(x=>/^[A-Z][A-Z0-9 -]{0,15}$/.test(x)))],periods=Math.max(1,Math.min(4,Number(item.blocksPerSectionPerWeek??item.periodsPerWeek)||1)),mode=item.mode==='preferred'?'preferred':'strict',alternatePoolId=mode==='preferred'?(item.alternatePoolId||null):null,overrides=item.sectionPoolOverrides&&typeof item.sectionPoolOverrides==='object'&&!Array.isArray(item.sectionPoolOverrides)?item.sectionPoolOverrides:{};if(!courseCode||year<1||year>4||semester<1||semester>8)throw Object.assign(new Error('Each lab course needs a course code and valid year and semester.'),{status:400});const key=[courseCode.toUpperCase(),year,semester].join('|'),previous=grouped.get(key);grouped.set(key,{labId:labId||previous?.labId||null,courseCode,year,semester,subjectName:subjectName||previous?.subjectName||'',periods,sections:[...new Set([...(previous?.sections||[]),...sections])],mainPoolId:item.mainPoolId||previous?.mainPoolId||null,alternatePoolId:alternatePoolId||previous?.alternatePoolId||null,alternateMaxSections:item.alternateMaxSections==null?previous?.alternateMaxSections??null:Math.max(1,Math.min(100,Number(item.alternateMaxSections)||1)),mode,sectionPoolOverrides:overrides});}
  const labIds=[...new Set([...grouped.values()].map(x=>x.labId).filter(Boolean))];if(labIds.length){const valid=(await db.query("select id from labs where id=any($1::uuid[]) and (department_id is null or department_id=$2)",[labIds,departmentId])).rows;if(valid.length!==labIds.length)throw Object.assign(new Error('Choose labs from this department’s Lab setup list.'),{status:400});}
  for(const row of grouped.values()){
   const exists=await db.query(`select 1 where exists(select 1 from syllabus_structures s join semester_subjects ss on ss.structure_id=s.id where s.department_id=$1 and s.program=$2 and ss.subject_code=$3 and ss.year=$4 and ss.semester=$5 and lower(trim(ss.type)) in ('lab','skill','project','projects_lab')) or exists(select 1 from coordinator_assignment_sheets c,jsonb_array_elements(c.data->'years') y,jsonb_array_elements(y->'semesters') t,jsonb_array_elements(t->'subjects') sj where c.department_id=$1 and c.program=$2 and c.academic_year=$6 and upper(trim(sj->>'code'))=upper(trim($3)) and (y->>'year')::int=$4 and (t->>'semester')::int=$5 and lower(trim(sj->>'type')) in ('lab','skill','project','projects_lab'))`,[departmentId,program,row.courseCode,row.year,row.semester,academicYear]);
   if(!exists.rowCount&&!row.subjectName)throw Object.assign(new Error(`${row.courseCode} is not a lab course in the HOD Assignment Sheet for Year ${row.year} Semester ${row.semester}.`),{status:400});
   let mainPoolId=row.mainPoolId;
   if(!mainPoolId)mainPoolId=(await db.query('select vr.venue_id from labs l join lab_venue_rooms vr on vr.classroom_id=l.room_id where l.id=$1 limit 1',[row.labId])).rows[0]?.venue_id;
   if(!mainPoolId)throw Object.assign(new Error(`${row.courseCode} needs a main lab pair. Choose a lab pool before saving.`),{status:400});
   if(row.alternatePoolId===mainPoolId)throw Object.assign(new Error(`${row.courseCode} main and backup labs must be different.`),{status:400});
   const poolIds=[mainPoolId,...(row.alternatePoolId?[row.alternatePoolId]:[])],validPools=await db.query('select id from lab_venues where id=any($1::uuid[]) and active',[poolIds]);
   if(validPools.rowCount!==poolIds.length)throw Object.assign(new Error(`${row.courseCode} uses an unavailable lab pair.`),{status:400});
   const prior=(await db.query(`select id from lab_courses where department_id=$1 and program=$2 and academic_year=$3 and course_code=$4 and year_number=$5 and semester_number=$6 order by (lab_id is null) desc limit 1`,[departmentId,program,academicYear,row.courseCode,row.year,row.semester])).rows[0];
   const saved=prior?(await db.query(`update lab_courses set lab_id=$2,sections=$3,updated_by=$4,updated_at=now(),custom_course_name=$5,periods_per_week=$6 where id=$1 returning id`,[prior.id,row.labId,row.sections,req.user.sub,row.subjectName||null,row.periods])).rows[0]:(await db.query(`insert into lab_courses(lab_id,department_id,program,academic_year,course_code,year_number,semester_number,sections,updated_by,custom_course_name,periods_per_week)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,[row.labId,departmentId,program,academicYear,row.courseCode,row.year,row.semester,row.sections,req.user.sub,row.subjectName||null,row.periods])).rows[0];
   await db.query(`insert into lab_course_rooms(course_id,department_id,program,academic_year,year_of_study,semester,course_code,main_pool_id,alternate_pool_id,alternate_max_sections,locked,mode,blocks_per_section_per_week,section_pool_overrides,updated_by,updated_at)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,$11,$12,$13::jsonb,$14,now())
    on conflict(course_id) do update set main_pool_id=excluded.main_pool_id,alternate_pool_id=excluded.alternate_pool_id,
     alternate_max_sections=excluded.alternate_max_sections,locked=false,mode=excluded.mode,
     blocks_per_section_per_week=excluded.blocks_per_section_per_week,section_pool_overrides=excluded.section_pool_overrides,
     updated_by=excluded.updated_by,updated_at=now()`,[saved.id,departmentId,program,academicYear,row.year,row.semester,row.courseCode,mainPoolId,row.alternatePoolId,
     row.alternatePoolId?row.alternateMaxSections:null,row.mode,row.periods,JSON.stringify(row.sectionPoolOverrides),req.user.sub]);
  }
  const codes=[...new Set([...oldCodes,...[...grouped.values()].map(x=>x.courseCode)])];for(const code of codes){const roomIds=(await db.query(`select distinct c.id from lab_course_rooms m join lab_venue_rooms vr on vr.venue_id=m.main_pool_id or (m.mode='preferred' and vr.venue_id=m.alternate_pool_id) join classrooms c on c.id=vr.classroom_id where m.department_id=$1 and m.program=$2 and m.academic_year=$3 and m.course_code=$4`,[departmentId,program,academicYear,code])).rows.map(row=>row.id);await db.query('delete from subject_allowed_rooms where department_id=$1 and subject_code=$2',[departmentId,code]);for(const id of roomIds)await db.query('insert into subject_allowed_rooms(department_id,subject_code,room_id) values($1,$2,$3) on conflict do nothing',[departmentId,code,id]);}
  await db.query('commit');res.json({saved:grouped.size});
 }catch(e){await db.query('rollback');throw e;}finally{db.release();}
});

async function saveClosedSlots(db,labId,roomId,slots){
 if(!Array.isArray(slots)||slots.some(slot=>!Number.isInteger(Number(slot.day))||Number(slot.day)<1||Number(slot.day)>6||!['forenoon','afternoon'].includes(slot.halfDay)))throw Object.assign(new Error('Choose a weekday and half-day for every closed slot.'),{status:400});
 await db.query('delete from lab_closed_slots where lab_id=$1',[labId]);await db.query('delete from room_closed_slots where room_id=$1',[roomId]);
 for(const slot of slots){const day=Number(slot.day),half=slot.halfDay,note=String(slot.note||'').trim();await db.query('insert into lab_closed_slots(lab_id,day,half_day,note) values($1,$2,$3,$4) on conflict(lab_id,day,half_day) do update set note=excluded.note',[labId,day,half,note]);await db.query('insert into room_closed_slots(room_id,day_of_week,period_start,period_end,note) values($1,$2,$3,$4,$5)',[roomId,day,half==='forenoon'?1:4,half==='forenoon'?3:7,note]);}
}

labSetupRouter.post('/labs',allowRoles('academic_coordinator'),async(req,res)=>{
 const {name,type='lab',seats=null,rooms=1,years=[1,2,3,4],departmentId=null,closedSlots=[],poolId=null}=req.body||{};if(typeof name!=='string'||!name.trim()||!['lab','projects_lab'].includes(type)||seats!==null&&(!Number.isInteger(Number(seats))||Number(seats)<1||Number(seats)>5000)||!Number.isInteger(Number(rooms))||Number(rooms)<1||Number(rooms)>100||!Array.isArray(years)||years.some(year=>!Number.isInteger(Number(year))||Number(year)<1||Number(year)>4))return res.status(400).json({message:'Enter a lab name, years, room count, and valid seat count.'});if(departmentId)await requireDepartment(req,departmentId);
 const db=await pool.connect();try{await db.query('begin');if(poolId){const validPool=await db.query('select id from lab_venues where id=$1 and active',[poolId]);if(!validPool.rowCount)throw Object.assign(new Error('Choose an active lab pair.'),{status:400});}const room=(await db.query(`insert into classrooms(room_code,room_name,building_name,active,room_type,is_test,capacity,department_id) values($1,$1,'Academic Block',true,$2,false,$3,$4) returning id`,[name.trim(),type,seats===null?null:Number(seats),departmentId])).rows[0];const lab=(await db.query('insert into labs(room_id,name,type,seats,department_id,rooms_count,year_numbers) values($1,$2,$3,$4,$5,$6,$7) returning *',[room.id,name.trim(),type,seats===null?null:Number(seats),departmentId,Number(rooms),[...new Set(years.map(Number))]])).rows[0];if(poolId)await db.query('insert into lab_venue_rooms(venue_id,classroom_id) values($1,$2) on conflict do nothing',[poolId,room.id]);await saveClosedSlots(db,lab.id,room.id,closedSlots);await db.query('commit');res.status(201).json({lab:{...lab,room_id:room.id,active:true}});}catch(e){await db.query('rollback');if(e.code==='23505')return res.status(409).json({message:'A lab with that name already exists.'});throw e;}finally{db.release();}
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
