import {pool} from '../config/db.js';
import {
 activeSemesterFor,
 normalizeTerm,
 parseAcademicYearSpan,
 resolveBatchesForTerm
} from './timetableBatchTerm.js';

const idsOf=value=>[...new Set((Array.isArray(value)?value:[value]).filter(Boolean).map(String))];
export async function readLinkedCoordinatorData(db,sheet){
 if(sheet.assignment_mode!=='linked'||!sheet.linked_structure_id)return sheet.data;
 const [rowsResult,settingsResult,overridesResult]=await Promise.all([
  db.query(`select ss.id,ss.year,ss.semester,ss.subject_code,ss.subject_name,ss.type,ss.periods_per_week,ss.elective_block_key,x.id section_id,x.section_name,x.academic_year,a.faculty_id,a.confirmed_at from semester_subjects ss left join academic_sections x on x.department_id=$2 and x.year_number=ss.year and x.semester_number=ss.semester left join lateral(select a.faculty_id,a.confirmed_at from subject_assignments a where a.semester_subject_id=ss.id and a.section=x.id order by a.confirmed_at desc nulls last limit 1) a on true where ss.structure_id=$1 order by ss.year,ss.semester,ss.subject_code,x.section_name`,[sheet.linked_structure_id,sheet.department_id]),
  db.query(`select semester_subject_id,solver_type,block_length,confirmed,last_hod_snapshot from coordinator_subject_settings where sheet_id=$1 and row_state<>'removed_by_hod'`,[sheet.id]),
  db.query(`select o.subject_setting_id,s.semester_subject_id,o.section_id,o.faculty_id from coordinator_section_teacher_overrides o join coordinator_subject_settings s on s.id=o.subject_setting_id where s.sheet_id=$1 and o.staff_role='main'`,[sheet.id])
 ]);
 const settingBySubject=new Map(settingsResult.rows.map(row=>[String(row.semester_subject_id),row])),overrideByCell=new Map(overridesResult.rows.map(row=>[`${row.semester_subject_id}:${row.section_id}`,String(row.faculty_id)])),rows=rowsResult.rows;
 const years=Array.from({length:4},(_,index)=>{const year=index+1,yearRows=rows.filter(row=>Number(row.year)===year),sections=[...new Map(yearRows.filter(row=>row.section_id).map(row=>[String(row.section_id),{name:row.section_name,academicYear:row.academic_year}])).values()];return {year,sections,semesters:[1,2].map(offset=>{const semester=(year-1)*2+offset,items=yearRows.filter(row=>Number(row.semester)===semester),subjects=[...new Map(items.map(row=>[String(row.id),row])).values()].map(subject=>{const settings=settingBySubject.get(String(subject.id)),snapshot=settings?.last_hod_snapshot||{},changed=settings&&(snapshot.type!==subject.type||snapshot.code!==subject.subject_code||snapshot.name!==subject.subject_name||Number(snapshot.periodsPerWeek)!==Number(subject.periods_per_week)),assignments=Object.fromEntries(sections.map(section=>{const row=items.find(item=>item.id===subject.id&&item.section_name===section.name&&item.academic_year===section.academicYear),override=row?.section_id&&overrideByCell.get(`${subject.id}:${row.section_id}`);return [section.name,override?[override]:row?.faculty_id?[String(row.faculty_id)]:[]];}));return {id:String(subject.id),code:subject.subject_code,name:subject.subject_name,type:settings?.solver_type||subject.type,periodsPerWeek:Number(subject.periods_per_week)||0,blockLength:settings?.block_length||undefined,assignments,confirmed:Boolean(settings?.confirmed)&&!changed,source:'hod',electiveBlockKey:subject.elective_block_key||null};});return {semester,subjects};})};});
 return {...(sheet.data||{}),years};
}
const dayPeriodSlots=(availability={},maxPeriod=6,lunchAfter=3)=>{
 const matrix=availability.day_period_matrix||availability.availability?.matrix||{};const slots=[],mode=availability.availability_mode||availability.availability?.mode||'anytime';
 for(const [day,cells] of Object.entries(matrix)){
  for(const [rawPeriod,value] of Object.entries(cells||{})){
   const sourcePeriod=Array.isArray(cells)?Number(rawPeriod)+1:Number(rawPeriod);
   const lunchSlot=lunchAfter+1;
   if(sourcePeriod===lunchSlot&&Object.keys(cells||{}).length>maxPeriod)continue;
   const period=Object.keys(cells||{}).length>maxPeriod&&sourcePeriod>lunchSlot?sourcePeriod-1:sourcePeriod;
   const selected=value===true||value==='allowed';
   const allowed=mode==='busy_at_these_times'||mode==='busy_times'?!selected:selected;
   if(allowed&&period>=1&&period<=maxPeriod)slots.push([Number(day),period]);
  }
 }
 if(slots.length||['custom','only_these_times','busy_at_these_times'].includes(mode))return slots;
 const preset=['mornings','mornings_only'].includes(mode)?'mornings':['afternoons','afternoons_only'].includes(mode)?'afternoons':'any';
 return {preset,days:[1,2,3,4,5,6]};
};

export async function buildTimetableSolverInput({departmentId,program='B.Tech',academicYear,years,term=null,semester,sectionIds,startFromPublished=false,roomCountRuleOverride=null},db=pool){
 if(parseAcademicYearSpan(academicYear)?.span!==1)
  throw Object.assign(new Error('Enter the calendar academic year (for example, 2026-2027). Batch years are read from the HOD assignment sheet.'),{status:400});
 const resolvedTerm=normalizeTerm(term??semester);
 const termParity=resolvedTerm==='even'?0:1;
 const requestedYears=[...new Set((years||[]).map(Number))];
 if(!requestedYears.length||requestedYears.some(year=>!Number.isInteger(year)||year<1||year>4)||!sectionIds?.length)
  throw Object.assign(new Error('Select at least one year and section.'),{status:400});
 const sectionsResult=await db.query(`select id,department_id,year_number,semester_number,section_name,academic_year from academic_sections
  where id=any($1::uuid[]) and department_id=$2 and year_number=any($3::int[]) and semester_number % 2 = $4 order by year_number,section_name`,
  [sectionIds,departmentId,requestedYears,termParity]);
 const sections=sectionsResult.rows.filter(section=>
  Number(section.semester_number)===activeSemesterFor(Number(section.year_number),resolvedTerm)
 );
 if(!sections.length||sections.length!==new Set(sectionIds).size)
  throw Object.assign(new Error('Selected sections do not match the department, year, term/semester, and academic year.'),{status:400});
 // The selected sections define the run. Extra years from an older client
 // must not introduce missing-sheet blockers for classes outside that scope.
 const targetYears=[...new Set(sections.map(section=>Number(section.year_number)))].sort((a,b)=>a-b);
 const primarySemester=activeSemesterFor(targetYears[0],resolvedTerm);
 const collegeActiveSemesters=[1,2,3,4].map(year=>activeSemesterFor(year,resolvedTerm));
 const collegeSectionCountResult=await db.query(`select count(distinct (year_number,section_name))::int as count
  from academic_sections where department_id=$1 and year_number between 1 and 4 and semester_number=any($2::int[])`,
  [departmentId,collegeActiveSemesters]);
 // n - k is a college room-pool policy. It must use all active sections in
 // the department, not only the sections selected for this generation run.
 const collegeSectionCount=Math.max(sections.length,Number(collegeSectionCountResult.rows[0]?.count)||0);

 // Read all batch coordinator assignment sheets for this department and programme, then map each batch
 // to its year_of_study = academicYearStart - batchStartYear + 1 and activeSemester = (y-1)*2 + (even?2:1).
 const allSheets=(await db.query(`select s.id,s.department_id,s.program,s.academic_year,s.data,s.updated_at,c.mode assignment_mode,c.linked_structure_id
  from coordinator_assignment_sheets s left join coordinator_sheet_settings c on c.sheet_id=s.id
  where s.department_id=$1 and (s.program=$2 or s.program like $2||'%' or $2 like s.program||'%')
  order by (s.program=$2) desc,s.updated_at desc`,[departmentId,program])).rows;
 if(!allSheets.length)throw Object.assign(new Error('Import the HOD assignment sheet for this department first.'),{status:409});

 for(let index=0;index<allSheets.length;index++)allSheets[index]={...allSheets[index],data:await readLinkedCoordinatorData(db,allSheets[index])};

 const batchInfo=resolveBatchesForTerm({sheets:allSheets,academicYear,term:resolvedTerm,sections});
 const batchByYear=new Map(batchInfo.batches.map(b=>[Number(b.yearOfStudy),b]));
 const matchedBatchYears=[...new Set(batchInfo.batches.filter(b=>targetYears.includes(b.yearOfStudy)&&b.batchAcademicYear).map(b=>b.batchAcademicYear))];
 const scopeAcademicYears=[...new Set([academicYear,...matchedBatchYears])];
 const activeSemestersInYears=[...new Set(targetYears.map(y=>activeSemesterFor(y,resolvedTerm)).filter(Boolean))];
 const latestSheetUpdatedAt=batchInfo.batches.filter(b=>targetYears.includes(b.yearOfStudy)&&b.sheetUpdatedAt).map(b=>new Date(b.sheetUpdatedAt).getTime()).sort((a,b)=>b-a)[0]||null;

 const assignments=[],pendingHodEntries=[],electiveBlocks=[],legacyElectiveRows=[];
 for(const yearNumber of targetYears){
  const activeSem=activeSemesterFor(yearNumber,resolvedTerm);
  const resolved=batchByYear.get(yearNumber);
  if(!resolved||!resolved.sheetId){
   pendingHodEntries.push({
    blocking:true,ok:false,year:yearNumber,semester:activeSem,
    message:`No HOD assignment sheet found for Year ${yearNumber} (${resolved?.batchAcademicYear?`Batch ${resolved.batchAcademicYear} · `:''}Semester ${activeSem}).`
   });
   continue;
  }
  if(!resolved.subjects.length){
   pendingHodEntries.push({
    blocking:true,ok:false,year:yearNumber,semester:activeSem,batch:resolved.batchAcademicYear,
    message:`Year ${yearNumber} (Batch ${resolved.batchAcademicYear} · Semester ${activeSem}) has no courses in the HOD assignment sheet.`
   });
   continue;
  }
  for(const subject of resolved.subjects){
   const assignmentMap=subject.assignments||{};
   const electiveBlock=String(subject.type||'').toLowerCase()==='elective'&&subject.electiveBlock&&Array.isArray(subject.electiveBlock.courses)?subject.electiveBlock:null;
   if(String(subject.type||'').toLowerCase()==='elective'&&!electiveBlock)legacyElectiveRows.push({year:yearNumber,semester:activeSem,code:subject.code||'',name:subject.name||'',sections:sections.filter(item=>item.year_number===yearNumber).map(item=>String(item.id))});
   if(electiveBlock)electiveBlocks.push({id:`${yearNumber}:${activeSem}:${subject.id||subject.code||subject.name}`,name:subject.code||subject.name||'',code:subject.code||'',year:yearNumber,semester:activeSem,periodsPerWeek:Number(subject.periodsPerWeek??subject.periods_per_week)||0,sameTimeForAllSections:electiveBlock.sameTimeForAllSections!==false,notAt840:electiveBlock.notAt840!==false,sections:sections.filter(item=>item.year_number===yearNumber).map(item=>({id:String(item.id),name:item.section_name})),courses:(electiveBlock.courses||[]).filter(course=>course.confirmed===true).map(course=>{const sectionNames=sections.filter(item=>item.year_number===yearNumber).map(item=>item.section_name),offeredSections=course.offeredSections||sectionNames,assignments=Object.fromEntries(sectionNames.map(name=>{const explicit=idsOf(course.assignments?.[name]);return [name,explicit.length?explicit:(course.teacherId?[String(course.teacherId)]:[])];}));return {id:String(course.id||course.code||''),name:course.name||'',code:course.code||'',type:'elective',periodsPerWeek:Number(subject.periodsPerWeek??subject.periods_per_week)||0,offeredSections,assignments};})});
   const ppw=Number(subject.periodsPerWeek??subject.periods_per_week)||0;
   const yearSections=sections.filter(item=>item.year_number===yearNumber);
   if(electiveBlock&&ppw>0){
    if(!electiveBlock.courses.length)pendingHodEntries.push({blocking:true,ok:false,year:yearNumber,semester:activeSem,subject:subject.name||subject.code||'Elective block',message:`Elective block ${subject.name||subject.code||''} has no courses.`});
    for(const course of electiveBlock.courses){
     const courseLabel=course.name||course.code||'Elective subject';
     if(course.confirmed!==true){pendingHodEntries.push({blocking:false,ok:false,year:yearNumber,semester:activeSem,subject:courseLabel,message:`${courseLabel} in block ${subject.name||subject.code||''} is waiting for confirmation in the HOD sheet.`});continue;}
     const offeredSections=course.offeredSections||yearSections.map(item=>item.section_name),teachersBySection=new Map(yearSections.filter(section=>offeredSections.includes(section.section_name)).map(section=>{const explicit=idsOf(course.assignments?.[section.section_name]);return [section.section_name,explicit.length?explicit:(course.teacherId?[String(course.teacherId)]:[])];}));
     const missingSections=[...teachersBySection].filter(([,ids])=>!ids.length).map(([name])=>name);
     if(missingSections.length){pendingHodEntries.push({blocking:true,ok:false,year:yearNumber,semester:activeSem,subject:courseLabel,message:`Confirmed elective subject ${courseLabel} needs a teacher for section${missingSections.length===1?'':'s'} ${missingSections.join(', ')}.`});continue;}
     if(!yearSections.length)continue;
     const blockId=`${yearNumber}:${activeSem}:${subject.id||subject.code||subject.name}`,byTeacher=new Map();
     for(const [sectionName,teacherIds] of teachersBySection)for(const teacherId of teacherIds){const group=byTeacher.get(teacherId)||[];group.push(yearSections.find(item=>item.section_name===sectionName));byTeacher.set(teacherId,group);}
     for(const [teacherId,groupSections] of byTeacher){const validSections=groupSections.filter(Boolean);if(!validSections.length)continue;assignments.push({section:validSections[0],subject:{...course,type:'elective',periodsPerWeek:ppw,__electiveBlock:{id:blockId,name:subject.code||subject.name,code:subject.code,settings:electiveBlock,sectionIds:validSections.map(item=>String(item.id)),sectionNames:validSections.map(item=>item.section_name)}},teacherIds:[teacherId],batchAcademicYear:resolved.batchAcademicYear,activeSemester:activeSem});}
    }
   }else if(ppw>0){
    for(const section of yearSections){
     const key=section.section_name,teacherIds=idsOf(assignmentMap[key]);
     if(subject.confirmed===true)assignments.push({section,subject,teacherIds,batchAcademicYear:resolved.batchAcademicYear,activeSemester:activeSem});
     else pendingHodEntries.push({blocking:false,ok:false,year:yearNumber,semester:activeSem,section:key,subject:subject.name||subject.code||'Subject',message:`${subject.name||subject.code||'Subject'} for Year ${yearNumber} ${key} is waiting for confirmation in the HOD sheet.`});
     if(subject.confirmed===true&&!teacherIds.length)pendingHodEntries.push({blocking:true,ok:false,year:yearNumber,section:key,subject:subject.name||subject.code||'Subject',message:`${subject.name||subject.code||'A subject'} for Year ${yearNumber} ${key} is marked unconfirmed/unassigned in the HOD sheet.`});
    }
   }
  }
 }

 const sheetTeacherIds=assignments.flatMap(item=>item.teacherIds);
 const availSemesters=[...new Set([primarySemester,...activeSemestersInYears].filter(n=>n>=1&&n<=8))];
 const [roomRows,yearPoolRows,poolSettingRow,roomClosedRows,labCoursesRows,labRoomsRows,labVenuesRows,labClosedRows,rulesRows,specialRows,homeRows,settingsRows,submissionRows,crossPublishedRows,allDeptTeachers]=await Promise.all([
  db.query(`select c.id,c.room_code name,c.room_type,c.capacity,c.department_id,c.active from classrooms c where not coalesce(c.is_test,false) and (c.department_id is null or c.department_id=$1) order by c.room_code`,[departmentId]),
  db.query('select year_number,classroom_id from room_year_pools'),
  db.query('select allow_borrow,room_count_rule from room_pool_settings where id=true'),
  db.query('select room_id,day_of_week,period_start,period_end from room_closed_slots'),
  db.query(`select lc.id,lc.course_code,lc.academic_year,lc.year_number,lc.semester_number,lc.sections,lc.periods_per_week,lc.custom_course_name
    from lab_courses lc where lc.department_id=$1 and lc.academic_year=any($2::text[]) and lc.semester_number % 2 = $5 and lc.year_number=any($3::int[])
    and (lc.program=$4 or lc.program like $4||'%' or $4 like lc.program||'%')
    order by (lc.academic_year=$6) asc,lc.updated_at desc`,[departmentId,scopeAcademicYears,targetYears,program,termParity,academicYear]),
  db.query(`select lcr.course_code,lcr.academic_year,lcr.year_of_study,lcr.semester,lcr.main_pool_id,lcr.alternate_pool_id,lcr.alternate_max_sections,lcr.mode,lcr.blocks_per_section_per_week,lcr.section_pool_overrides,
    lp.name main_pool_name,lp.room_ids main_room_ids,lp.sections_at_time main_sections_at_time,lp.seats main_pool_seats,
    alt.name alt_pool_name,alt.room_ids alt_room_ids,alt.sections_at_time alt_sections_at_time,alt.seats alt_pool_seats
    from lab_course_rooms lcr left join lab_pools lp on lp.id=lcr.main_pool_id left join lab_pools alt on alt.id=lcr.alternate_pool_id
    where lcr.department_id=$1 and lcr.academic_year=any($2::text[]) and lcr.semester % 2 = $4
    and (lcr.program=$3 or lcr.program like $3||'%' or $3 like lcr.program||'%')
    order by (lcr.academic_year=$5) desc,lcr.updated_at desc`,[departmentId,scopeAcademicYears,program,termParity,academicYear]),
  db.query(`select id,name,year_numbers,active,room_ids,seats,sections_at_time,used_together from lab_pools where active order by name`),
  db.query(`select l.room_id,lcs.day,lcs.half_day from lab_closed_slots lcs join labs l on l.id=lcs.lab_id`),
  db.query(`select r.*,d.title,d.evaluator_key from timetable_rules r join timetable_rule_definitions d on d.code=r.rule_code
    where (r.department_id is null or r.department_id=$1) and (r.academic_year is null or r.academic_year=any($2::text[]))
    and (r.year_of_study is null or r.year_of_study=any($3::int[])) and (r.semester is null or r.semester=any($4::int[]) or r.semester % 2 = $5) and r.status='active'`,[departmentId,scopeAcademicYears,targetYears,availSemesters,termParity]),
  db.query(`select * from special_periods where department_id=$1 and academic_year=any($2::text[]) and (year_of_study is null or year_of_study=any($3::int[])) and (semester is null or semester=any($4::int[]) or semester % 2 = $5)`,[departmentId,scopeAcademicYears,targetYears,availSemesters,termParity]),
  db.query(`select year_number,section_name,room_id,batch_size from section_home_rooms where department_id=$1 and academic_year=any($2::text[]) and (program=$3 or program like $3||'%' or $3 like program||'%')
    order by (academic_year=$4) asc,(room_id is not null) asc`,[departmentId,scopeAcademicYears,program,academicYear]),
  db.query(`select year_number,settings from generation_settings where department_id=$1 and academic_year=any($2::text[]) and (semester_number=any($3::int[]) or semester_number % 2 = $4) and year_number=any($5::int[])
    order by (academic_year=$6) asc,updated_at asc`,[departmentId,scopeAcademicYears,availSemesters,termParity,targetYears,academicYear]),
  db.query(`select s.id,s.submitted_at,s.note from hod_assignment_submissions s where s.department_id=$1 order by s.submitted_at desc limit 1`,[departmentId]),
  // Cross-year published timetables from generated versions ONLY (never old manual timetable grids).
  db.query(`select e.day_of_week,e.period_start,e.period_end,e.entry_type,
      array_agg(distinct st.faculty_id) filter (where st.faculty_id is not null) faculty_ids,
      array_agg(distinct er.classroom_id) filter (where er.classroom_id is not null) room_ids
    from timetable_schedule_events e
    join timetable_schedule_versions v on v.id=e.version_id
    left join timetable_schedule_event_staff st on st.event_id=e.id
    left join timetable_schedule_event_rooms er on er.event_id=e.id
    where v.status='published'
      and not exists (
        select 1 from timetable_schedule_event_sections es where es.event_id=e.id and es.academic_section_id=any($1::uuid[])
      )
    group by e.id`,[sectionIds]),
  db.query(`select f.id,coalesce(f.full_name,u.full_name) name,f.department_id from faculty f left join users u on u.id=f.user_id where f.active and (f.department_id=$1 or f.id=any($2::uuid[]))`,[departmentId,sheetTeacherIds])
 ]);

 // If an HOD handoff was submitted AFTER coordinator sheet was last updated, emit non-blocking warning unless unreviewed
 if(submissionRows.rows[0]&&latestSheetUpdatedAt&&new Date(submissionRows.rows[0].submitted_at).getTime()>latestSheetUpdatedAt){
  pendingHodEntries.push({
   blocking:false,ok:false,
   message:`HOD submitted an updated assignment sheet (${new Date(submissionRows.rows[0].submitted_at).toLocaleDateString()}) newer than the current coordinator sheet.`
  });
 }

 const specialTeacherIds=specialRows.rows.map(r=>r.teacher_id).filter(Boolean).map(String);
 const ruleTeacherIds=rulesRows.rows.filter(r=>r.scope_type==='teacher'&&r.scope_ref).map(r=>String(r.scope_ref));
 const teacherIds=[...new Set([...sheetTeacherIds,...specialTeacherIds,...ruleTeacherIds])];
 const subjectCodes=[...new Set(assignments.map(item=>String(item.subject.code||item.subject.subjectCode||'').trim()).filter(Boolean))];

 const [availabilityRows,subjectRows]=await Promise.all([
  teacherIds.length?db.query(`select faculty_id,availability,availability_mode,day_period_matrix,availability_rule_mode,first_period_limit,max_periods_per_week from teacher_availability where department_id=$1 and academic_year=any($2::text[]) and (semester_number=any($3::int[]) or semester_number % 2 = $4) and faculty_id=any($5::uuid[]) order by (academic_year=$6) asc`,[departmentId,scopeAcademicYears,availSemesters,termParity,teacherIds,academicYear]):{rows:[]},
  subjectCodes.length?db.query('select id,code from subjects where department_id=$1 and code=any($2::text[])',[departmentId,subjectCodes]):{rows:[]}
 ]);

 const facultyById=new Map(allDeptTeachers.rows.map(item=>[String(item.id),item]));
 const subjectIdByCode=new Map(subjectRows.rows.map(item=>[String(item.code).toLowerCase(),String(item.id)]));
 const availabilityById=new Map(availabilityRows.rows.map(item=>[String(item.faculty_id),item]));
 const homeRoomMap=new Map(homeRows.rows.map(item=>[`${item.year_number}:${item.section_name}`,{roomId:item.room_id?String(item.room_id):null,batchSize:Number(item.batch_size)||60}]));
 const settingsByYear=new Map(settingsRows.rows.map(item=>[Number(item.year_number),item.settings||{}]));
 const settingsForYear=year=>{
  const value=settingsByYear.get(Number(year))||{};
  return {
   firstPeriodStart:value.firstPeriodStart||'08:40',
   periodLength:Number(value.periodLength)||50,
   periodsPerDay:Number(value.periodsPerDay)||6,
   lunchAfter:Number(value.lunchAfter)||3,
   lunchDuration:Number(value.lunchDuration)||50,
   labBlockPeriods:Math.max(2,Math.min(6,Number(value.labBlockPeriods)||3)),
   days:Array.isArray(value.days)&&value.days.length?value.days.map(Number):[1,2,3,4,5,6],
   excludedSlots:Array.isArray(value.excludedSlots)?value.excludedSlots:[]
  };
 };

 const poolYearByRoomId=new Map();for(const row of yearPoolRows.rows){const id=String(row.classroom_id),years=poolYearByRoomId.get(id)||[];years.push(Number(row.year_number));poolYearByRoomId.set(id,[...new Set(years)]);}
 for(const row of homeRows.rows){if(!row.room_id)continue;const id=String(row.room_id),years=poolYearByRoomId.get(id)||[];years.push(Number(row.year_number));poolYearByRoomId.set(id,[...new Set(years)]);}
 const allowBorrow=poolSettingRow.rows[0]?.allow_borrow!==false;
 const allowedRoomCountRules=new Set(['all_assigned_rooms','n_minus_1','n_minus_2','n_minus_3']);
 if(roomCountRuleOverride&&!allowedRoomCountRules.has(roomCountRuleOverride))
  throw Object.assign(new Error('Choose a supported room-count plan.'),{status:400});
 const savedRoomCountRule=roomCountRuleOverride||poolSettingRow.rows[0]?.room_count_rule||'all_assigned_rooms';
 const roomCountRule=savedRoomCountRule;

 const rooms=roomRows.rows.map(row=>({
  id:String(row.id),
  name:row.name,
  type:row.room_type==='projects_lab'?'projects_lab':row.room_type==='lab'?'lab':'classroom',
  capacity:row.capacity,
  active:Boolean(row.active),
  year:(poolYearByRoomId.get(String(row.id))||[])[0]??null,
  years:poolYearByRoomId.get(String(row.id))||[],
  weeklyBlockCapacity:12
 }));
 const activeClassroomIds=rooms.filter(r=>r.active&&r.type==='classroom').map(r=>r.id);
 const roomsByYear={};
 for(const r of rooms){
  if(r.active&&r.type==='classroom')for(const roomYear of r.years||[])
   roomsByYear[roomYear]=[...(roomsByYear[roomYear]||[]),r.id];
 }

 const labByCode=new Map();
 const ensureVirtualPoolRooms=(poolId,poolName,seats,rawRoomIds,sectionsAtTime=1)=>{
  const realIds=(rawRoomIds||[]).map(String).filter(Boolean);
  if(realIds.length)return [realIds];
  if(!poolId)return [];
  const cap=Math.max(1,Number(sectionsAtTime)||1);
  const groups=[];
  for(let i=0;i<cap;i++){
   const vid=cap===1?`pool:${poolId}`:`pool:${poolId}:${i+1}`;
   if(!rooms.some(r=>r.id===vid)){
    rooms.push({id:vid,name:cap===1?(poolName||'Lab Pool'):`${poolName||'Lab Pool'} #${i+1}`,type:'lab',capacity:seats||null,active:true,year:null,weeklyBlockCapacity:12,syntheticPool:true});
   }
   groups.push([vid]);
  }
  return groups;
 };
 for(const row of labRoomsRows.rows){
  const key=`${row.year_of_study||''}:${String(row.course_code).toLowerCase()}`;
  if(labByCode.has(key))continue;
  if(row.year_of_study&&row.semester&&Number(row.semester)!==activeSemesterFor(row.year_of_study,resolvedTerm))continue;
  const mainSlotGroups=ensureVirtualPoolRooms(row.main_pool_id,row.main_pool_name,row.main_pool_seats,row.main_room_ids,row.main_sections_at_time);
  const altSlotGroups=row.mode==='preferred'&&row.alternate_pool_id
   ?ensureVirtualPoolRooms(row.alternate_pool_id,row.alt_pool_name,row.alt_pool_seats,row.alt_room_ids,row.alt_sections_at_time)
   :[];
  const groups=[
   ...mainSlotGroups.map(roomIds=>({venueId:String(row.main_pool_id),roomIds})),
   ...altSlotGroups.map(roomIds=>({venueId:String(row.alternate_pool_id),roomIds}))
  ];
  const allRoomIds=[...new Set(groups.flatMap(g=>g.roomIds))];
  labByCode.set(key,{
   venueIds:[...new Set(groups.map(g=>g.venueId))],
   roomIds:allRoomIds,
   roomGroups:groups.map(g=>g.roomIds),
   roomGroupVenues:Object.fromEntries(groups.map(g=>[g.roomIds[0],g.venueId])),
   blocksPerWeek:Math.max(1,Number(row.blocks_per_section_per_week)||1),
   sectionOverrides:row.section_pool_overrides||{}
  });
  labByCode.set(String(row.course_code).toLowerCase(),labByCode.get(key));
 }

 for(const v of labVenuesRows.rows){
  if(!(v.room_ids||[]).length&&!rooms.some(r=>r.id===`pool:${v.id}`)){
   ensureVirtualPoolRooms(v.id,v.name,v.seats,[],v.sections_at_time);
  }
 }

 const seenLabCourses=new Set();
 const labPrecheck=[];
 for(const lc of labCoursesRows.rows){
  if(Number(lc.semester_number)!==activeSemesterFor(lc.year_number,resolvedTerm))continue;
  const lcKey=`${lc.year_number}:${String(lc.course_code).toLowerCase()}`;
  if(seenLabCourses.has(lcKey))continue;
  seenLabCourses.add(lcKey);
  const match=labByCode.get(`${lc.year_number}:${String(lc.course_code).toLowerCase()}`)||labByCode.get(String(lc.course_code).toLowerCase());
  const hasLab=Boolean(match&&match.roomIds?.length);
  const hasSections=Array.isArray(lc.sections)&&lc.sections.length>0;
  if(!hasLab||!hasSections){
   labPrecheck.push({
    courseCode:lc.course_code,
    subject:lc.custom_course_name||lc.course_code,
    hasLab,sections:lc.sections||[],ok:false,
    message:!hasLab?`Lab course ${lc.custom_course_name||lc.course_code} has no lab room or pool selected in Lab setup.`:`Lab course ${lc.custom_course_name||lc.course_code} has no sections selected in Lab setup.`
   });
  }
 }

 const roomIdsFor=section=>{
  const homeInfo=homeRoomMap.get(`${section.year_number}:${section.section_name}`);
  const homeId=homeInfo?.roomId;
  const yearPool=roomsByYear[section.year_number]||[];
  const borrowedPools=allowBorrow?Object.entries(roomsByYear).filter(([year])=>Number(year)!==Number(section.year_number)).flatMap(([,ids])=>ids):[];
  const poolList=[...yearPool,...borrowedPools];
  return [...new Set([homeId,...poolList].filter(rid=>rid&&activeClassroomIds.includes(rid)))];
 };
 const roomIdsForBlock=item=>{
  const ids=(item.subject.__electiveBlock?.sectionIds||[]).map(id=>sections.find(section=>String(section.id)===String(id))).filter(Boolean).map(roomIdsFor);
  return ids.length?ids.slice(1).reduce((common,next)=>common.filter(id=>next.includes(id)),ids[0]):roomIdsFor(item.section);
 };
 const batchSizeFor=item=>{
  const ids=item.subject.__electiveBlock?.sectionIds||[];
  if(!ids.length)return homeRoomMap.get(`${item.section.year_number}:${item.section.section_name}`)?.batchSize||60;
  return ids.reduce((largest,id)=>{const section=sections.find(row=>String(row.id)===String(id));return Math.max(largest,section?homeRoomMap.get(`${section.year_number}:${section.section_name}`)?.batchSize||60:0);},0);
 };

 const tasks=[];
 const secondPersonsBySection={};
 // Build non-teacher and lab assistant fallback pools dynamically when needed from sheet.
 for(const item of assignments){
  const subject=item.subject,code=String(subject.code||subject.subjectCode||'').trim(),name=String(subject.name||subject.subjectName||code||'Subject'),type=String(subject.type||'theory').toLowerCase();
  const gSet=settingsForYear(item.section.year_number);
  const periods=Math.max(0,Number(subject.periodsPerWeek??subject.periods_per_week)||0);
  const isLab=['lab','laboratory'].includes(type);
  const isElective=type==='elective'||Boolean(subject.electiveGroup||subject.elective_group);
  const isContinuous=type==='continuous'||Number(subject.blockSize||0)>1;
  const homeInfo=homeRoomMap.get(`${item.section.year_number}:${item.section.section_name}`)||{batchSize:60};
  const subjectId=subjectIdByCode.get(code.toLowerCase())||subject.subjectId||subject.subject_id||null;

  if(isLab){
   const lab=labByCode.get(`${item.section.year_number}:${code.toLowerCase()}`)||labByCode.get(code.toLowerCase());
   const blocks=Math.max(1,lab?.blocksPerWeek||Math.round(periods/(Number(gSet.labBlockPeriods)||3))||1);
   const secRoomIds=lab?.roomIds||[];
   const secRoomGroups=lab?.roomGroups||[];
   const assistantList=item.teacherIds.slice(1);
   for(let b=0;b<blocks;b++){
    tasks.push({
     key:`${item.section.id}:${code}:lab:${b+1}`,
     classIds:subject.__electiveBlock?.sectionIds||[String(item.section.id)],
     subjectId,subjectCode:code,subjectName:name,type:'lab',
     teacherIds:item.teacherIds.slice(0,1),
     secondPersonOptions:assistantList.length?assistantList:[],
      requiresAssistant:assistantList.length>0&&!subject.__electiveBlock,
     periodCount:Number(gSet.labBlockPeriods)||3,
     roomIds:secRoomIds,
     roomGroups:secRoomGroups,
     roomGroupVenues:lab?.roomGroupVenues||{},
      batchSize:homeInfo.batchSize||60,
      ...(subject.__electiveBlock?{alignmentKey:subject.__electiveBlock.settings?.sameTimeForAllSections===false?`${subject.__electiveBlock.id}:${item.section.id}:lab:${b+1}`:`${subject.__electiveBlock.id}:lab:${b+1}`,electiveBlockId:subject.__electiveBlock.id,electiveBlockName:subject.__electiveBlock.name,electiveBlockCode:subject.__electiveBlock.code,electiveCourseCode:code,outsideClassroom:true,disallowedPeriods:subject.__electiveBlock.settings?.notAt840===false?[]:[1]}: {})
    });
   }
  } else if(isContinuous){
   const blockSize=Math.max(2,Number(subject.blockSize||subject.block_periods||periods));
   const count=Math.max(1,Math.floor(periods/blockSize));
   for(let b=0;b<count;b++){
    tasks.push({
     key:`${item.section.id}:${code}:cont:${b+1}`,
     classIds:[String(item.section.id)],
     subjectId,subjectCode:code,subjectName:name,type:'continuous',
     teacherIds:item.teacherIds,periodCount:blockSize,
     roomIds:roomIdsFor(item.section),batchSize:homeInfo.batchSize||60
    });
   }
  } else {
   const eGroup=String(subject.electiveGroup||subject.elective_group||code||'elective');
   for(let n=0;n<periods;n++){
    const block=subject.__electiveBlock;
    tasks.push({
     key:`${item.section.id}:${code}:${n+1}`,
     classIds:block?.sectionIds||[String(item.section.id)],
     subjectId,subjectCode:code,subjectName:name,
     type:isElective?'elective':'theory',
     alignmentKey:isElective?`${block?.id||`${item.section.year_number}:${item.activeSemester}:${eGroup}`}:p${n+1}`:'',
     electiveGroup:isElective?(block?.id||eGroup):undefined,
     electiveBlockId:block?.id||null,electiveBlockName:block?.name||null,electiveBlockCode:block?.code||null,electiveCourseCode:block?code:null,
     disallowedPeriods:block&&block.settings?.notAt840!==false?[1]:[],
     outsideClassroom:Boolean(block),
     teacherIds:item.teacherIds,periodCount:1,
     roomIds:block?roomIdsForBlock(item):roomIdsFor(item.section),batchSize:block?batchSizeFor(item):(homeInfo.batchSize||60)
    });
   }
  }
 }

 const blockedSlots=[];
 for(const slot of crossPublishedRows.rows){
  const start=Number(slot.period_start),end=Number(slot.period_end);
  for(let p=start;p<=end;p++){
   for(const tid of slot.faculty_ids||[])blockedSlots.push({teacherId:String(tid),day:Number(slot.day_of_week),period:p,labGroup:slot.entry_type==='lab'});
   for(const rid of slot.room_ids||[])blockedSlots.push({roomId:String(rid),day:Number(slot.day_of_week),period:p});
  }
 }
 for(const closed of roomClosedRows.rows){
  for(let p=Number(closed.period_start);p<=Number(closed.period_end);p++){
   blockedSlots.push({roomId:String(closed.room_id),day:Number(closed.day_of_week),period:p});
  }
 }
 for(const lc of labClosedRows.rows){
  const ps=lc.half_day==='forenoon'?[1,2,3]:[4,5,6];
  for(const p of ps)blockedSlots.push({roomId:String(lc.room_id),day:Number(lc.day),period:p});
 }

 const fixedEvents=[];
 for(const special of specialRows.rows){
  const matching=sections.filter(section=>(special.year_of_study==null||Number(special.year_of_study)===section.year_number)&&(!special.section_names?.length||special.section_names.includes(section.section_name)));
  const lowerName=String(special.name||'').toLowerCase();
  const specialType=lowerName.includes('library')?'library':lowerName.includes('counsell')?'counselling':'special';
  const sameTime=Boolean(special.same_time||special.same_time_for_all_sections);
  const placement=String(special.placement?.kind||special.placement||'any').toLowerCase();
  const placementDays=Array.isArray(special.placement_days)&&special.placement_days.length?special.placement_days.map(Number):undefined;
  const countsTowardTotal=special.counts_toward_total!==undefined?Boolean(special.counts_toward_total):(specialType==='special');

  for(const section of matching){
   const gSet=settingsForYear(section.year_number);
   let fixedPeriod;
   const disallowedPeriods=[];
   if(placement.includes('not_first_hour')||placement.includes('not at 8:40'))disallowedPeriods.push(1);
   if(placement.includes('last period')||placement.includes('1:40'))fixedPeriod=gSet.periodsPerDay;

   for(let count=0;count<Number(special.periods_per_week||1);count++){
    const key=`special:${special.id}:${section.id}:${count+1}`;
    const taskTeachers=special.teacher_source==='none'||!special.teacher_id?[]:[String(special.teacher_id)];
    tasks.push({
     key,fixedKey:key,classIds:[String(section.id)],
     subjectId:null,subjectName:special.name,type:specialType,
     teacherIds:taskTeachers,periodCount:1,
     countsTowardTotal,
     outsideClassroom:specialType!=='special',
     allowedDays:placementDays,
     fixedPeriod,
     disallowedPeriods:disallowedPeriods.length?disallowedPeriods:undefined,
     alignmentKey:sameTime?`special:${special.id}:${count+1}`:'',
     roomIds:[]
    });
    if(disallowedPeriods.length){
     // Keep as task-level rule, NOT a whole-section blockedSlot!
     for(const p of disallowedPeriods){
      for(const d of gSet.days){
       // Store excluded days/periods cleanly via task constraint if needed; solver checks disallowedPeriods if passed or fixedRule
      }
     }
    }
   }
  }
 }

 const teachers=teacherIds.map(id=>{
  const avail=availabilityById.get(id),slots=dayPeriodSlots(avail);
  const row={
   id,name:facultyById.get(id)?.name||'Faculty',
   availabilityMode:avail?.availability_rule_mode||'strict',
   firstPeriodLimit:Number(avail?.first_period_limit??avail?.availability?.firstPeriodLimit??6),
   maxPerWeek:Number(avail?.max_periods_per_week)||30
  };
  if(Array.isArray(slots))row.availableSlots=slots;else Object.assign(row,slots);
  return row;
 });

 for(const rule of rulesRows.rows){
  if(rule.rule_code==='first_hour_caps'&&rule.scope_type==='teacher'){
   const teacher=teachers.find(item=>item.id===String(rule.scope_ref));
   if(teacher){
    const rawLim=rule.params?.max_theory??rule.params?.limit??teacher.firstPeriodLimit;
    teacher.firstPeriodLimit=Number(rawLim);
    teacher.firstHourRule={ruleId:String(rule.id),label:rule.title,mode:rule.mode,weight:Number(rule.weight)||0,relaxations:[{kind:'raise_limit',teacherId:teacher.id,from:teacher.firstPeriodLimit,to:teacher.firstPeriodLimit+1}]};
   }
  }
  if(rule.rule_code==='fixed_slot'&&rule.scope_type==='section'&&rule.scope_ref){
   const secId=String(rule.scope_ref),p=rule.params||{};
   const matchTask=tasks.find(t=>t.classIds.includes(secId)&&(!p.subject_id||String(t.subjectId)===String(p.subject_id))&&!t.fixedDay);
   if(matchTask){
    matchTask.fixedKey=matchTask.key;
    matchTask.fixedDay=Number(p.day);
    matchTask.fixedPeriod=Number(p.period);
    fixedEvents.push({key:matchTask.key,day:Number(p.day),period:Number(p.period),label:rule.title,rule:{key:String(rule.id),label:rule.title,mode:rule.mode,weight:Number(rule.weight)||50}});
   }
  }
 }

 const weights={};
 for(const rule of rulesRows.rows){
  if(rule.mode==='ignored')continue;
  const w=Number(rule.weight)||5;
  if(['no_repeat','subject_once_per_day'].includes(rule.evaluator_key)&&rule.mode==='preferred')weights.sameSubjectPerDay=Math.max(weights.sameSubjectPerDay||0,w);
  if(['avoid_gaps'].includes(rule.evaluator_key)&&rule.mode==='preferred')weights.teacherGaps=Math.max(weights.teacherGaps||0,w);
  if(['no_back_to_back'].includes(rule.evaluator_key)&&rule.mode==='preferred')weights.maxConsecutive=Math.max(weights.maxConsecutive||0,w);
  if(['first_hour_fairness'].includes(rule.evaluator_key))weights.firstPeriodFairness=Math.max(weights.firstPeriodFairness||0,w);
  if(['minimize_room_changes'].includes(rule.evaluator_key))weights.fewerRoomChanges=Math.max(weights.fewerRoomChanges||0,w);
  if(['timetable_stability'].includes(rule.evaluator_key))weights.stability=Math.max(weights.stability||0,w);
 }

 const previous=startFromPublished?(await db.query(`select e.event_key as "taskKey",e.day_of_week as "day",e.period_start as "period" from timetable_schedule_events e join timetable_schedule_versions v on v.id=e.version_id where v.department_id=$1 and v.academic_year=$2 and v.status='published'
  and exists(select 1 from timetable_schedule_event_sections es where es.event_id=e.id and es.academic_section_id=any($3::uuid[]))`,[departmentId,academicYear,sectionIds])).rows:[];

 return {
  years:targetYears.map(year=>({year,batchAcademicYear:batchByYear.get(year)?.batchAcademicYear||null,activeSemester:activeSemesterFor(year,resolvedTerm),...settingsForYear(year)})),
  periods:[],
  classes:sections.map(section=>{
   const gSet=settingsForYear(section.year_number);
   return {
    id:String(section.id),name:`${section.year_number} ${section.section_name}`,
    year:Number(section.year_number),semester:activeSemesterFor(section.year_number,resolvedTerm),
    batchAcademicYear:batchByYear.get(section.year_number)?.batchAcademicYear||null,
    periodsPerDay:gSet.periodsPerDay,lunchAfter:gSet.lunchAfter,
    days:gSet.days,excludedSlots:gSet.excludedSlots,allowedRoomIds:roomIdsFor(section)
   };
  }),
  tasks,teachers,rooms,
  labVenues:labVenuesRows.rows.filter(v=>(v.year_numbers||[]).some(year=>targetYears.includes(Number(year)))).map(v=>({id:String(v.id),name:v.name,yearNumbers:(v.year_numbers||[]).map(Number),roomIds:(v.room_ids||[]).length?(v.room_ids||[]).map(String):Array.from({length:Math.max(1,Number(v.sections_at_time)||1)},(_,i)=>(Number(v.sections_at_time)||1)===1?`pool:${v.id}`:`pool:${v.id}:${i+1}`),sectionsAtTime:Number(v.sections_at_time)||1,usedTogether:Boolean(v.used_together),active:Boolean(v.active)})),
  roomCountRule,
  roomPoolSettings:{allowBorrow,roomCountRule},
  roomCountContext:{collegeSectionCount,selectedSectionCount:sections.length},
  labPrecheck,
  labTeamPrecheck:[],
  blockedSlots,fixedEvents,lockedCells:[],previous,weights,
  pendingHodEntries,electiveBlocks,legacyElectiveRows,
  batches:batchInfo.batches.filter(batch=>targetYears.includes(Number(batch.yearOfStudy))).map(({subjects:_,...rest})=>rest),
  term:resolvedTerm,
  timeLimitSeconds:20,
  ruleSnapshot:rulesRows.rows
 };
}
