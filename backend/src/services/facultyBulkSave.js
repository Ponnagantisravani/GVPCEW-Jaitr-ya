export async function saveAttendanceRows(db,d,facultyId,userId){
 await db.query(`with saved as (
  insert into attendance(student_id,subject_id,faculty_id,classroom_id,attendance_date,status)
  select e.student_id,$3,$4,$5,$6,e.status from unnest($1::uuid[],$2::text[]) e(student_id,status)
  on conflict(student_id,subject_id,attendance_date) do update
   set status=excluded.status,faculty_id=excluded.faculty_id,classroom_id=excluded.classroom_id,marked_at=now()
  returning id,status
 ) insert into attendance_logs(attendance_id,event_type,payload)
 select id,'faculty_update',jsonb_build_object('actor',$7::text,'status',status) from saved`,
 [d.entries.map(x=>x.studentId),d.entries.map(x=>x.status),d.subjectId,facultyId,d.classroomId,d.date,userId]);
}
export async function saveMarksRows(db,d,facultyId){
 await db.query(`insert into marks(student_id,subject_id,examination_type,score,maximum_score,created_by)
 select e.student_id,$3,$4,e.score,$5,$6 from unnest($1::uuid[],$2::numeric[]) e(student_id,score)
 on conflict(student_id,subject_id,examination_type) do update set
 score=excluded.score,maximum_score=excluded.maximum_score,created_by=excluded.created_by,assignment_scores=null,updated_at=now()`,
 [d.entries.map(x=>x.studentId),d.entries.map(x=>x.score),d.subjectId,d.type,d.maximum,facultyId]);
}
