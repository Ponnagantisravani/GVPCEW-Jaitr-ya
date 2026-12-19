import {pool} from '../config/db.js';
import {env} from '../config/env.js';

/**
 * Single canonical SQL CTE reading generated published versions first and falling back
 * to live legacy `timetable` rows ONLY for sections without a published generated version.
 */
export const UNIFIED_PUBLISHED_SLOTS_CTE=`
with published_generated_sections as (
  select distinct es.academic_section_id
  from timetable_schedule_events e
  join timetable_schedule_versions v on v.id=e.version_id
  join timetable_schedule_event_sections es on es.event_id=e.id
  where v.status='published'
),
unified_timetable_slots as (
  select
    e.id,
    v.id as version_id,
    v.version_number,
    es.academic_section_id as section_id,
    x.department_id,
    x.year_number,
    x.semester_number,
    x.section_name,
    d.name as department,
    v.academic_year,
    e.day_of_week,
    e.period_start,
    e.period_end,
    coalesce(nullif(e.metadata->>'startTime','')::time, ('08:40'::time + ((e.period_start - 1) * interval '50 minutes'))::time) as start_time,
    coalesce(nullif(e.metadata->>'endTime','')::time, ('08:40'::time + (e.period_end * interval '50 minutes'))::time) as end_time,
    e.entry_type,
    e.subject_id,
    coalesce(su.code, '') as subject_code,
    coalesce(su.name, e.title) as subject_name,
    e.title,
    (select st.faculty_id from timetable_schedule_event_staff st where st.event_id=e.id and st.staff_role='main' limit 1) as faculty_id,
    coalesce((select array_agg(st.faculty_id) from timetable_schedule_event_staff st where st.event_id=e.id), array[]::uuid[]) as staff_ids,
    coalesce((select string_agg(distinct coalesce(f.full_name, u.full_name), ', ') from timetable_schedule_event_staff st join faculty f on f.id=st.faculty_id left join users u on u.id=f.user_id where st.event_id=e.id), '') as faculty_name,
    (select er.classroom_id from timetable_schedule_event_rooms er where er.event_id=e.id limit 1) as classroom_id,
    coalesce((select array_agg(er.classroom_id) from timetable_schedule_event_rooms er where er.event_id=e.id), array[]::uuid[]) as room_ids,
    coalesce((select string_agg(distinct c.room_code, ', ') from timetable_schedule_event_rooms er join classrooms c on c.id=er.classroom_id where er.event_id=e.id), '') as room_code,
    'generated'::text as source,
    v.published_at,
    v.updated_at as updated_at,
    to_jsonb(v)->>'signed_document_name' as signed_document_name
  from timetable_schedule_events e
  join timetable_schedule_versions v on v.id=e.version_id
  join timetable_schedule_event_sections es on es.event_id=e.id
  join academic_sections x on x.id=es.academic_section_id
  join departments d on d.id=x.department_id
  left join subjects su on su.id=e.subject_id
  where v.status='published'

  union all

  select
    t.id,
    t.generated_version_id as version_id,
    1 as version_number,
    t.academic_section_id as section_id,
    x.department_id,
    x.year_number,
    x.semester_number,
    x.section_name,
    d.name as department,
    t.academic_year,
    t.day_of_week,
    null::int as period_start,
    null::int as period_end,
    t.start_time,
    t.end_time,
    t.entry_type,
    t.subject_id,
    coalesce(su.code, '') as subject_code,
    coalesce(su.name, '') as subject_name,
    coalesce(su.name, '') as title,
    t.faculty_id,
    case when t.faculty_id is not null then array[t.faculty_id] else array[]::uuid[] end as staff_ids,
    coalesce(f.full_name, u.full_name, '') as faculty_name,
    t.classroom_id,
    case when t.classroom_id is not null then array[t.classroom_id] else array[]::uuid[] end as room_ids,
    coalesce(c.room_code, '') as room_code,
    'legacy'::text as source,
    t.published_at,
    t.updated_at,
    null::text as signed_document_name
  from timetable t
  join academic_sections x on x.id=t.academic_section_id
  join departments d on d.id=x.department_id
  left join subjects su on su.id=t.subject_id
  left join faculty f on f.id=t.faculty_id
  left join users u on u.id=f.user_id
  left join classrooms c on c.id=t.classroom_id
  where t.status='published'
    and t.academic_section_id not in (select academic_section_id from published_generated_sections)
)
`;

export async function getPublishedSlots(db=pool,{sectionIds=null,facultyId=null,departmentId=null,academicYear=null,dayOfWeek=null}={}){
 const conditions=['1=1'];
 const params=[];
 if(sectionIds?.length){params.push(sectionIds);conditions.push(`section_id=any($${params.length}::uuid[])`);}
 if(facultyId){params.push(facultyId);conditions.push(`$${params.length}::uuid=any(staff_ids)`);}
 if(departmentId){params.push(departmentId);conditions.push(`department_id=$${params.length}::uuid`);}
 if(academicYear){params.push(academicYear);conditions.push(`academic_year=$${params.length}`);}
 if(dayOfWeek!=null){params.push(Number(dayOfWeek));conditions.push(`day_of_week=$${params.length}`);}
 const {rows}=await db.query(`${UNIFIED_PUBLISHED_SLOTS_CTE}
  select * from unified_timetable_slots
  where ${conditions.join(' and ')}
  order by year_number,section_name,day_of_week,start_time,id`,params);
 return rows;
}

/**
 * Shared conflict check across currently live published versions using the solver checker
 * when snapshots exist, plus cross-section SQL checks across unified slots.
 */
export async function checkPublishedConflicts(db=pool,{departmentId=null,academicYear=null}={}){
 const issues=[];
 // 1. Run independent Python checker on every published generated version
 if(env.timetableSolverUrl){
  const versions=(await db.query(`select id,department_id,academic_year,semester_number,solver_input,solver_result
   from timetable_schedule_versions where status='published' and ($1::uuid is null or department_id=$1) and ($2::text is null or academic_year=$2)`,[departmentId,academicYear])).rows;
  for(const v of versions){
   try{
    const response=await fetch(`${env.timetableSolverUrl}/check`,{
     method:'POST',
     headers:{'content-type':'application/json',...(env.timetableSolverSecret?{'x-solver-secret':env.timetableSolverSecret}:{})},
     body:JSON.stringify({input:v.solver_input,events:v.solver_result?.events||[],roomAssignments:v.solver_result?.roomAssignments||{},requireCompleteGrid:true})
    });
    if(response.ok){
     const report=await response.json();
     for(const hv of report.hardViolations||[]){
      issues.push({type:hv.code||'rule_violation',severity:'error',message:hv.message,academicYear:v.academic_year,semester:v.semester_number,source:'checker'});
     }
    }
   }catch{}
  }
 }

 // 2. Cross-version / cross-legacy overlap check across unified published slots
 const {rows:clashes}=await db.query(`${UNIFIED_PUBLISHED_SLOTS_CTE},
  faculty_clashes as (
   select 'faculty_overlap'::text as kind,a.day_of_week,a.start_time,a.end_time,
    coalesce(nullif(a.faculty_name,''),a.faculty_id::text) as resource,
    a.year_number||' '||a.section_name||' ('||a.subject_code||') vs '||b.year_number||' '||b.section_name||' ('||b.subject_code||')' as detail
   from unified_timetable_slots a
   join unified_timetable_slots b on a.id::text<b.id::text and a.day_of_week=b.day_of_week
    and a.academic_year=b.academic_year and a.start_time<b.end_time and b.start_time<a.end_time
    and a.staff_ids&&b.staff_ids and a.section_id<>b.section_id
  ),
  room_clashes as (
   select 'room_overlap'::text as kind,a.day_of_week,a.start_time,a.end_time,
    coalesce(nullif(a.room_code,''),a.classroom_id::text) as resource,
    a.year_number||' '||a.section_name||' ('||a.subject_code||') vs '||b.year_number||' '||b.section_name||' ('||b.subject_code||')' as detail
   from unified_timetable_slots a
   join unified_timetable_slots b on a.id::text<b.id::text and a.day_of_week=b.day_of_week
    and a.academic_year=b.academic_year and a.start_time<b.end_time and b.start_time<a.end_time
    and a.room_ids&&b.room_ids and a.section_id<>b.section_id
  )
  select * from faculty_clashes union all select * from room_clashes`);

 for(const c of clashes){
  issues.push({type:c.kind,severity:'error',message:`Day ${c.day_of_week} ${String(c.start_time).slice(0,5)}–${String(c.end_time).slice(0,5)} · ${c.resource}: ${c.detail}`,source:'unified'});
 }
 return issues;
}
