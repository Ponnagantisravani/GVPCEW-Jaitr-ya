import {effectiveFacultyAssignments} from '../services/teachingAssignments.js';
import { Router } from '../utils/router.js';
import { pool } from '../config/db.js';
import { requireAuth, allowRoles } from '../middleware/auth.js';
import { z } from 'zod';
import { validDate } from './faculty.js';
export const studentRouter = Router();
studentRouter.use(requireAuth, allowRoles('student','student_coordinator'));
studentRouter.use(async (req,res,next)=>{
 try{const {rows}=await pool.query('select id,user_id,roll_number,department_id,academic_section_id,section,section_label,full_name,active from students where user_id=$1',[req.user.sub]);if(!rows[0])return res.status(404).json({message:'Student profile not found. Contact the administrator.'});req.student=rows[0];next();}catch(e){next(e);}
});
const subjectScope=`exists(select 1 from ${effectiveFacultyAssignments} fa where fa.subject_id=su.id and fa.academic_section_id=$2 and fa.status='active')`;
const assignmentScope=`a.academic_section_id=$2 and exists(select 1 from ${effectiveFacultyAssignments} fa where fa.subject_id=su.id and fa.faculty_id=a.faculty_id and fa.academic_section_id=$2 and fa.status='active')`;
studentRouter.get('/faculty',async(req,res)=>{
 const {rows}=await pool.query(`select distinct f.id,coalesce(f.full_name,u.full_name) full_name,lower(coalesce(f.full_name,u.full_name)) normalized_name,su.code,su.name subject from ${effectiveFacultyAssignments} t join faculty f on f.id=t.faculty_id left join users u on u.id=f.user_id join subjects su on su.id=t.subject_id where t.academic_section_id=$1 and t.status='active' order by lower(coalesce(f.full_name,u.full_name)),su.code`,[req.student.academic_section_id]);
 res.json({faculty:rows});
});
studentRouter.get('/profile',async(req,res)=>{
 const {rows}=await pool.query(`select s.id,u.full_name,u.email,s.roll_number,s.section,s.academic_section_id,d.name department,
 x.year_number AS "year",x.semester_number AS semester,x.academic_year,s.face_enrollment_status,
 to_jsonb(s)->'profile_details' profile_details,
 jsonb_build_object('course',to_jsonb(s)->'profile_details'->>'course',
 'batch',to_jsonb(s)->'profile_details'->>'batch',
 'department_code',to_jsonb(s)->'profile_details'->>'department_code') id_details
 from students s join users u on u.id=s.user_id left join departments d on d.id=s.department_id left join academic_sections x on x.id=s.academic_section_id where s.id=$1`,[req.student.id]);
 res.json({profile:rows[0]});
});
studentRouter.get('/attendance',async(req,res)=>{
 const s=req.student;
 const {rows}=await pool.query(`select su.code,su.name,count(a.id)::int classes,
 count(a.id) filter(where a.status in ('present','late'))::int present,
 round(100.0*count(a.id) filter(where a.status in ('present','late'))/nullif(count(a.id),0),1) percentage
 from subjects su left join attendance a on a.subject_id=su.id and a.student_id=$1 where ${subjectScope} or a.id is not null group by su.id order by su.code`,[s.id,s.academic_section_id]);
 const classes=rows.reduce((sum,r)=>sum+r.classes,0),present=rows.reduce((sum,r)=>sum+r.present,0);
 res.json({overall:classes?Math.round(1000*present/classes)/10:0,subjects:rows});
});
studentRouter.get('/marks',async(req,res)=>{
 const {rows}=await pool.query(`select su.code,su.name,m.examination_type,m.score,m.maximum_score,
 round(100.0*m.score/nullif(m.maximum_score,0),2) percentage from marks m join subjects su on su.id=m.subject_id where m.student_id=$1 order by su.code,m.examination_type`,[req.student.id]);
 res.json({marks:rows,sgpa:null,cgpa:null});
});
studentRouter.get('/timetable',async(req,res)=>{
 const s=req.student;const active=await pool.query(`select 1 from timetable_schedule_versions v join timetable_schedule_events e on e.version_id=v.id join timetable_schedule_event_sections es on es.event_id=e.id where v.status='published' and es.academic_section_id=$1 limit 1`,[s.academic_section_id]);
 if(active.rowCount){const {rows}=await pool.query(`select * from (
  select e.id,e.day_of_week,(e.metadata->>'startTime')::time start_time,(e.metadata->>'endTime')::time end_time,e.entry_type,'published'::text status,
   coalesce(su.code,e.title) code,coalesce(su.name,e.title) subject,coalesce(f.full_name,u.full_name) faculty,case when e.entry_type in('library','counselling') then '' else coalesce((select string_agg(c.room_code,', ' order by c.room_code) from timetable_schedule_event_rooms er join classrooms c on c.id=er.classroom_id where er.event_id=e.id),'Lab venue') end classroom,es.academic_section_id,
   v.settings_snapshot->'years'->x.year_number::text->>'firstPeriodStart' first_period_start,(v.settings_snapshot->'years'->x.year_number::text->>'periodLength')::int period_length,(v.settings_snapshot->'years'->x.year_number::text->>'lunchAfter')::int lunch_after,(v.settings_snapshot->'years'->x.year_number::text->>'lunchDuration')::int lunch_duration,v.settings_snapshot->'years'->x.year_number::text->'days' working_days
  from timetable_schedule_versions v join timetable_schedule_events e on e.version_id=v.id join timetable_schedule_event_sections es on es.event_id=e.id join academic_sections x on x.id=es.academic_section_id left join subjects su on su.id=e.subject_id left join timetable_schedule_event_staff st on st.event_id=e.id and st.staff_role='main' left join faculty f on f.id=st.faculty_id left join users u on u.id=f.user_id where v.status='published' and e.event_type<>'elective_block' and es.academic_section_id=$1
  union all
  select e.id,e.day_of_week,(e.metadata->>'startTime')::time,(e.metadata->>'endTime')::time,e.entry_type,'published',coalesce(su.code,e.title),coalesce(su.name,e.title),coalesce(f.full_name,u.full_name),
   coalesce((select string_agg(c.room_code,', ' order by c.room_code) from timetable_schedule_elective_group_rooms gr join classrooms c on c.id=gr.classroom_id where gr.group_id=g.id),'Elective room'),gs.academic_section_id,
   v.settings_snapshot->'years'->x.year_number::text->>'firstPeriodStart',(v.settings_snapshot->'years'->x.year_number::text->>'periodLength')::int,(v.settings_snapshot->'years'->x.year_number::text->>'lunchAfter')::int,(v.settings_snapshot->'years'->x.year_number::text->>'lunchDuration')::int,v.settings_snapshot->'years'->x.year_number::text->'days'
  from timetable_schedule_versions v join timetable_schedule_events e on e.version_id=v.id join timetable_schedule_elective_groups g on g.event_id=e.id join timetable_schedule_elective_group_sections gs on gs.group_id=g.id join academic_sections x on x.id=gs.academic_section_id join timetable_schedule_elective_group_students st on st.group_id=g.id and st.student_id=$2 join semester_subjects ss on ss.id=g.semester_subject_id join subjects su on su.id=ss.subject_id join faculty f on f.id=g.faculty_id left join users u on u.id=f.user_id where v.status='published' and gs.academic_section_id=$1
 ) x order by day_of_week,start_time`,[s.academic_section_id,s.id]);return res.json({timetable:rows});}
 const {rows}=await pool.query(`select t.*,su.code,su.name subject,coalesce(f.full_name,u.full_name) faculty,c.room_code classroom from timetable t join subjects su on su.id=t.subject_id join faculty f on f.id=t.faculty_id left join users u on u.id=f.user_id join classrooms c on c.id=t.classroom_id where t.academic_section_id=$1 and t.status='published' order by t.day_of_week,t.start_time`,[s.academic_section_id]);res.json({timetable:rows});
});
studentRouter.get('/elective-choices',async(req,res)=>{
 const {rows}=await pool.query(`select ss.id subject_id,ss.elective_block_key block_key,ss.subject_code code,ss.subject_name name,ss.periods_per_week,
  coalesce(a.confirmed_at is not null,false) confirmed, c.status choice_status
  from semester_subjects ss join syllabus_structures st on st.id=ss.structure_id
  join subject_assignments a on a.semester_subject_id=ss.id and a.section=$1 and a.confirmed_at is not null
  left join student_elective_choices c on c.semester_subject_id=ss.id and c.student_id=$2 and c.block_key=ss.elective_block_key
  where ss.elective_block_key is not null and st.status='confirmed' and ss.year=(select year_number from academic_sections where id=$1) and ss.semester=(select semester_number from academic_sections where id=$1)
  order by ss.elective_block_key,ss.subject_code`,[req.student.academic_section_id,req.student.id]);
 const blocks=Object.values(rows.reduce((out,row)=>{const key=row.block_key,block=out[key]??={blockKey:key,selected:null,options:[]};if(row.choice_status==='confirmed')block.selected=row.subject_id;block.options.push({id:row.subject_id,code:row.code,name:row.name,periodsPerWeek:Number(row.periods_per_week)});return out;},{}));res.json({blocks});
});
studentRouter.put('/elective-choices/:blockKey',async(req,res)=>{
 const {semesterSubjectId}=req.body||{};if(typeof semesterSubjectId!=='string'||req.params.blockKey.length>100)return res.status(400).json({message:'Choose one of the elective options offered to your class.'});
 const choice=await pool.query(`select ss.id,ss.elective_block_key from semester_subjects ss join syllabus_structures st on st.id=ss.structure_id join subject_assignments a on a.semester_subject_id=ss.id and a.section=$2 and a.confirmed_at is not null where ss.id=$1 and ss.elective_block_key=$3 and st.status='confirmed' and ss.year=(select year_number from academic_sections where id=$2) and ss.semester=(select semester_number from academic_sections where id=$2)`,[semesterSubjectId,req.student.academic_section_id,req.params.blockKey]);
 if(!choice.rowCount)return res.status(404).json({message:'That subject is not offered to your class for this elective block.'});
 await pool.query(`insert into student_elective_choices(student_id,academic_section_id,block_key,semester_subject_id,status,confirmed_by,confirmed_at)
  values($1,$2,$3,$4,'confirmed',$5,now()) on conflict(student_id,block_key) do update set academic_section_id=excluded.academic_section_id,semester_subject_id=excluded.semester_subject_id,status='confirmed',confirmed_by=excluded.confirmed_by,confirmed_at=now()`,[req.student.id,req.student.academic_section_id,req.params.blockKey,semesterSubjectId,req.user.sub]);res.json({confirmed:true});
});
studentRouter.get('/assignments',async(req,res)=>{
 const s=req.student;
 const {rows}=await pool.query(`select a.id,a.title,a.description,a.deadline,su.code,su.name subject,
 case when x.id is not null then x.status when a.deadline<now() then 'late' else 'pending' end status
 from assignments a join subjects su on su.id=a.subject_id left join assignment_submissions x on x.assignment_id=a.id and x.student_id=$1 where ${assignmentScope} order by a.deadline`,[s.id,s.academic_section_id]);
 res.json({assignments:rows});
});
studentRouter.post('/assignments/:id/submit',async(req,res)=>{
 const parsed=z.object({url:z.string().url().max(2048).refine(value=>new URL(value).protocol==='https:')}).safeParse(req.body);
 if(!parsed.success)return res.status(400).json({message:'Enter a valid HTTPS link to your assignment.'});
 const s=req.student;const allowed=await pool.query(`select a.id from assignments a join subjects su on su.id=a.subject_id where a.id=$1 and ${assignmentScope}`,[req.params.id,s.academic_section_id]);
 if(!allowed.rowCount)return res.status(404).json({message:'Assignment not available to your class.'});
 await pool.query(`insert into assignment_submissions(assignment_id,student_id,submission_url,status)
 select id,$2,$3,case when deadline<now() then 'late' else 'submitted' end from assignments where id=$1
 on conflict(assignment_id,student_id) do update set submission_url=excluded.submission_url,submitted_at=now(),status=excluded.status`,[req.params.id,s.id,parsed.data.url]);
 res.json({message:'Assignment submitted.'});
});
studentRouter.get('/leave-requests',async(req,res)=>{
 const {rows}=await pool.query('select id,start_date,end_date,reason,status,reviewer_note,created_at,reviewed_at from leave_requests where student_id=$1 order by created_at desc',[req.student.id]);res.json({requests:rows});
});
studentRouter.post('/leave-requests',async(req,res)=>{
 const parsed=z.object({startDate:validDate,endDate:validDate,reason:z.string().trim().min(1).max(3000)}).refine(d=>d.endDate>=d.startDate).safeParse(req.body);
 if(!parsed.success)return res.status(400).json({message:'Enter valid start/end dates and a reason. End date cannot precede start date.'});
 const d=parsed.data,client=await pool.connect();try{await client.query('begin');
 const {rows}=await client.query('insert into leave_requests(student_id,start_date,end_date,reason) values($1,$2,$3,$4) returning *',[req.student.id,d.startDate,d.endDate,d.reason]);
 await client.query(`insert into notifications(user_id,title,body,type,link) select f.user_id,'New student leave request',$2,'leave','/faculty-dashboard' from faculty f where exists(select 1 from timetable t where t.faculty_id=f.id and t.academic_section_id=$1 and t.status='published')`,[req.student.academic_section_id,'Leave requested from '+d.startDate+' to '+d.endDate+'.']);
 await client.query('commit');res.status(201).json({request:rows[0]});}catch(e){await client.query('rollback');throw e;}finally{client.release();}
});
studentRouter.get('/dashboard',async(req,res)=>{
 const s=req.student;
 const [attendance,assignments,notices,events,notifications]=await Promise.all([
 pool.query(`select coalesce(round(100.0*count(*) filter(where status in ('present','late'))/nullif(count(*),0),1),0) percentage from attendance where student_id=$1`,[s.id]),
 pool.query(`select count(*)::int total from assignments a join subjects su on su.id=a.subject_id left join assignment_submissions x on x.assignment_id=a.id and x.student_id=$1 where x.id is null and a.deadline>=now() and ${assignmentScope}`,[s.id,s.academic_section_id]),
 pool.query(`select id,title,category,published_at from notices n where (expires_at is null or expires_at>now())
   and (target_academic_section_id is null or target_academic_section_id=$1) and (target_department_id is null or target_department_id=$2) order by published_at desc limit 4`,[s.academic_section_id,s.department_id]),
 pool.query('select id,title,category,starts_at,location from events where starts_at>now() order by starts_at limit 4'),
 pool.query('select id,title,body,type,link,created_at,read_at from notifications where user_id=$1 order by created_at desc limit 100',[req.user.sub])]);
 res.json({attendance:Number(attendance.rows[0].percentage),pendingAssignments:assignments.rows[0].total,notices:notices.rows,events:events.rows,notifications:notifications.rows});
});
