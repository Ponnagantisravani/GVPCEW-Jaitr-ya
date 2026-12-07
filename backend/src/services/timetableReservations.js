const sectionNumber = value => {
 const digits=String(value||'').match(/\d+/g)?.join('')||'1';
 const n=Number(digits);return n>=1&&n<=4?n:1;
};

export async function clearVersionReservations(db, versionId) {
 await db.query("delete from timetable_reservations where source_type='schedule_event' and source_id in (select id from timetable_schedule_events where version_id=$1)",[versionId]);
}

export async function reserveScheduleVersion(db, version) {
 const rows=await db.query(`select e.id event_id,e.day_of_week day,e.period_start,e.period_end,e.entry_type,
   coalesce(e.subject_id,ss.subject_id,(select subject_id from semester_subjects where id=g.semester_subject_id)) subject_id,(e.metadata->>'startTime')::time start_time,
   s.id section_id,s.year_number year,s.semester_number semester,s.section_name,s.academic_year batch,
   coalesce(g.faculty_id,(select faculty_id from timetable_schedule_event_staff where event_id=e.id and staff_role='main' order by faculty_id limit 1)) teacher_id,
   (select array_agg(faculty_id order by case staff_role when 'main' then 0 when 'assistant' then 1 else 2 end,faculty_id) from timetable_schedule_event_staff where event_id=e.id and staff_role in ('main','assistant','second_person')) staff_ids,
   (select faculty_id from timetable_schedule_event_staff where event_id=e.id and staff_role='second_person' order by faculty_id limit 1) second_teacher,
   g.id elective_group_id,g.faculty_id elective_teacher,
   coalesce((select classroom_id from timetable_schedule_elective_group_rooms gr where gr.group_id=g.id order by classroom_id limit 1),
     (select classroom_id from timetable_schedule_event_rooms er where er.event_id=e.id and er.room_role<>'lab' order by classroom_id limit 1)) room_id,
   (select classroom_id from timetable_schedule_event_rooms er where er.event_id=e.id and er.room_role='lab' order by classroom_id limit 1) lab_room_a,
   (select classroom_id from timetable_schedule_event_rooms er where er.event_id=e.id and er.room_role='lab' order by classroom_id limit 1 offset 1) lab_room_b,
   (select classroom_id from timetable_schedule_elective_group_rooms gr where gr.group_id=g.id order by classroom_id limit 1) elective_room
  from timetable_schedule_events e join timetable_schedule_event_sections es on es.event_id=e.id
  join academic_sections s on s.id=es.academic_section_id left join semester_subjects ss on ss.id=e.semester_subject_id
  left join timetable_schedule_elective_groups g on g.event_id=e.id and exists(select 1 from timetable_schedule_elective_group_sections gs where gs.group_id=g.id and gs.academic_section_id=s.id)
  where e.version_id=$1 order by e.day_of_week,e.period_start,s.section_name`,[version.id]);
 const seen=new Set();
 for(const r of rows.rows){
  const elective=Boolean(r.elective_group_id), lab=r.entry_type==='lab'&&!elective;
  const staff=elective?[r.elective_teacher]:lab?(r.staff_ids||[r.teacher_id,r.second_teacher]):[r.teacher_id];
  const rooms=elective?[r.elective_room]:lab?[r.lab_room_a,r.lab_room_b]:[r.room_id];
  if(lab&&(staff.length!==3||staff.some(x=>!x)||rooms.some(x=>!x)||rooms[0]===rooms[1]))throw Object.assign(new Error(`Lab ${r.section_name} needs three assigned teachers and two different lab rooms before publication.`),{status:409});
  for(let p=Number(r.period_start);p<=Number(r.period_end);p++){
   const groups=lab?['A','B']:[null];
   for(let i=0;i<groups.length;i++){
   const staffRows=lab?staff.map((teacherId,staffIndex)=>({teacherId,roomId:staffIndex===0?rooms[i]:null,sourceGroup:`${r.section_id}:${groups[i]}:T${staffIndex}`})):[{teacherId:staff[0]||null,roomId:rooms[0]||null,sourceGroup:`${r.section_id}${elective?':elective:'+r.elective_group_id:''}`}];
   for(let staffIndex=0;staffIndex<staffRows.length;staffIndex++){const row=staffRows[staffIndex],key=[r.event_id,r.section_id,groups[i]||'',staffIndex].join(':');if(seen.has(`${key}:${p}`))continue;seen.add(`${key}:${p}`);const firstStart=p===Number(r.period_start)&&i===0&&staffIndex===0?r.start_time:null;await db.query(`insert into timetable_reservations(source_type,source_id,source_group,batch,year,semester,section,section_id,day,period,subject_id,teacher_id,room_id,lab_group,start_time)
     values('schedule_event',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,[r.event_id,row.sourceGroup,r.batch,r.year,r.semester,sectionNumber(r.section_name),r.section_id,r.day,p,r.subject_id,row.teacherId,row.roomId,groups[i],firstStart]);}
   }
  }
 }
}

export async function reservationConflicts(db, departmentId, academicYear, semester, selectedSectionIds=[]) {
 return db.query(`select r.*,u.full_name teacher_name,c.room_code,ss.name subject_name,s.section_name,s.year_number
  from timetable_reservations r left join faculty f on f.id=r.teacher_id left join users u on u.id=f.user_id
  left join classrooms c on c.id=r.room_id left join academic_sections s on s.id=r.section_id
  left join subjects ss on ss.id=r.subject_id
  where r.status='published' and s.department_id=$1 and (r.teacher_id is not null or r.room_id is not null)
    and not (r.section_id=any($4::uuid[]) and r.batch=$2 and r.semester=$3)
  order by r.day,r.period`,[departmentId,academicYear,semester,selectedSectionIds]);
}
