import {Router} from '../utils/router.js';
import {z} from 'zod';
import {pool} from '../config/db.js';
import {requireAuth,allowRoles} from '../middleware/auth.js';
import {startMobileSession} from '../services/mobileAttendanceLifecycle.js';

export const testAttendanceSessionsRouter=Router();
testAttendanceSessionsRouter.use(requireAuth);
const coordinators=allowRoles('student_coordinator');
const faculty=allowRoles('faculty');
const startSchema=z.object({
 section_id:z.string().uuid(),
 subject_name:z.string().trim().min(1).max(120),
 section:z.string().trim().min(1).max(30),
 class_year:z.string().trim().min(1).max(40),
 session_type:z.enum(['theory','lab'])
}).strict();

testAttendanceSessionsRouter.get('/sections',coordinators,async(req,res)=>{
 const {rows}=await pool.query(`select x.id section_id,x.section_name,x.year_number,x.semester_number,x.academic_year,d.name department
  from students own join student_coordinator_sections cs on cs.user_id=own.user_id and cs.academic_section_id=own.academic_section_id
  join academic_sections x on x.id=cs.academic_section_id join departments d on d.id=x.department_id
  where own.user_id=$1 and own.academic_section_id is not null order by x.year_number,x.section_name`,[req.user.sub]);
 res.json({sections:rows});
});

testAttendanceSessionsRouter.post('/start',coordinators,async(req,res)=>{
 const parsed=startSchema.safeParse(req.body);
 if(!parsed.success)return res.status(400).json({message:'Enter the subject, assigned class, section and session type.'});
 const d=parsed.data;
 const allowed=(await pool.query(`select x.section_name,x.year_number,x.academic_year,s.bound_device_id
  from students s join student_coordinator_sections cs on cs.user_id=s.user_id and cs.academic_section_id=s.academic_section_id
  join academic_sections x on x.id=cs.academic_section_id
  where s.user_id=$1 and x.id=$2 and s.academic_section_id=x.id and x.section_name=$3`,[req.user.sub,d.section_id,d.section])).rows[0];
 if(!allowed)return res.status(403).json({message:'Choose the class and section assigned to your coordinator account.'});
 if(!allowed.bound_device_id)return res.status(409).json({message:'Register and bind the coordinator phone for Bluetooth attendance before starting.'});
 const durationSeconds=d.session_type==='theory'?3600:10800;
 const session=await startMobileSession({userId:req.user.sub,deviceId:allowed.bound_device_id,sectionId:d.section_id,source:'coordinator',durationSeconds,manualTestSession:{subjectName:d.subject_name,sectionLabel:d.section,classYear:d.class_year,sessionType:d.session_type}});
 res.status(201).json({session});
});

testAttendanceSessionsRouter.get('/coordinator/sessions',coordinators,async(req,res)=>{
 const {rows}=await pool.query(`select a.id,d.subject_name,d.section_label,d.class_year,d.session_type,a.starts_at,a.expires_at,
  case when d.status='active' and a.status='open' and a.stopped_at is null and a.expires_at>clock_timestamp() then 'active' else 'closed' end status,
  (select count(*)::int from attendance_records r where r.session_id=a.id and r.status in ('PRESENT','LATE')) present_count
  from attendance_sessions a join test_attendance_session_details d on d.session_id=a.id
  where a.coordinator_user_id=$1 order by a.starts_at desc limit 50`,[req.user.sub]);
 res.json({sessions:rows});
});

testAttendanceSessionsRouter.post('/:id/end',coordinators,async(req,res)=>{
 const client=await pool.connect();
 try{
  await client.query('begin');
  const session=(await client.query(`select a.id from attendance_sessions a join test_attendance_session_details d on d.session_id=a.id
   where a.id=$1 and a.coordinator_user_id=$2 and a.mobile_mode and a.status='open' and a.stopped_at is null for update`,[req.params.id,req.user.sub])).rows[0];
  if(!session){await client.query('rollback');return res.status(404).json({message:'Active test session not found.'});}
  await client.query("insert into attendance_records(session_id,student_id,status,created_at) select r.session_id,r.student_id,'ABSENT',clock_timestamp() from session_roster r where r.session_id=$1 on conflict(session_id,student_id) do nothing",[session.id]);
  await client.query("update attendance_sessions set status='closed',stopped_at=clock_timestamp(),expires_at=clock_timestamp(),late_expires_at=clock_timestamp() where id=$1",[session.id]);
  await client.query("update test_attendance_session_details set status='closed' where session_id=$1",[session.id]);
  await client.query("update mobile_push_outbox set state='expired',last_error='session_closed' where session_id=$1 and state='pending'",[session.id]);
  await client.query('commit');
  res.json({message:'Session ended.'});
 }catch(error){await client.query('rollback');throw error;}finally{client.release();}
});

testAttendanceSessionsRouter.get('/faculty/sessions',faculty,async(req,res)=>{
 const {rows}=await pool.query(`select a.id,d.subject_name,d.section_label,d.class_year,d.session_type,a.starts_at,a.expires_at,
  case when d.status='active' and a.status='open' and a.stopped_at is null and a.expires_at>clock_timestamp() then 'active' else 'closed' end status,
  coalesce(u.full_name,'Coordinator') coordinator_name,
  (select count(*)::int from attendance_records r where r.session_id=a.id and r.status in ('PRESENT','LATE')) present_count,
  (select count(*)::int from session_roster sr where sr.session_id=a.id) roster_count
  from attendance_sessions a join test_attendance_session_details d on d.session_id=a.id
  left join users u on u.id=a.coordinator_user_id
  order by (a.status='open' and a.expires_at>clock_timestamp()) desc,a.starts_at desc limit 200`);
 res.json({sessions:rows});
});

testAttendanceSessionsRouter.get('/faculty/sessions/:id',faculty,async(req,res)=>{
 const session=(await pool.query(`select a.id,d.subject_name,d.section_label,d.class_year,d.session_type,a.starts_at,a.expires_at,
  case when d.status='active' and a.status='open' and a.stopped_at is null and a.expires_at>clock_timestamp() then 'active' else 'closed' end status,
  coalesce(u.full_name,'Coordinator') coordinator_name
  from attendance_sessions a join test_attendance_session_details d on d.session_id=a.id left join users u on u.id=a.coordinator_user_id
  where a.id=$1`,[req.params.id])).rows[0];
 if(!session)return res.status(404).json({message:'Test attendance session not found.'});
 const {rows}=await pool.query(`select s.id student_id,s.roll_number,u.full_name,r.status,r.created_at marked_at
  from session_roster sr join students s on s.id=sr.student_id join users u on u.id=s.user_id
  join attendance_records r on r.session_id=sr.session_id and r.student_id=sr.student_id and r.status in ('PRESENT','LATE')
  where sr.session_id=$1 order by r.created_at,s.roll_number`,[req.params.id]);
 res.json({session,students:rows});
});
