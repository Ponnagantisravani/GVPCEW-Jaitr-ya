import {Router} from '../utils/router.js';
import {pool} from '../config/db.js';
import {requireAuth} from '../middleware/auth.js';
import {z} from 'zod';
import {UNIFIED_PUBLISHED_SLOTS_CTE} from '../services/publishedTimetableReader.js';
import {pagination,pageResult} from '../utils/pagination.js';
export const notificationsRouter=Router();
notificationsRouter.use(requireAuth);
notificationsRouter.get('/',async(req,res)=>{
 const page=pagination(req.query);
 const {rows}=await pool.query('select id,title,body,type,link,read_at,created_at,scheduled_for from notifications where user_id=$1 order by created_at desc,id desc limit $2 offset $3',[req.user.sub,page.limit+1,page.offset]);
 const result=pageResult(rows,page);res.json({notifications:result.rows,pagination:result.pagination});
});
notificationsRouter.get('/mobile-feed',async(req,res)=>{
 const [notices,classes,personal]=await Promise.all([
  pool.query('select id,title,body,read_at,created_at from notifications where user_id=$1 and (scheduled_for is null or scheduled_for<=now()) order by created_at desc limit 100',[req.user.sub]),
  pool.query(`${UNIFIED_PUBLISHED_SLOTS_CTE}
   select u.id::text||':'||day::date::text source,u.subject_name title,
   concat(u.subject_code,' · ',coalesce(nullif(u.room_code,''),'Campus'),' · Class begins at ',to_char(u.start_time,'HH24:MI'),' IST') body,
   ((day::date+u.start_time) at time zone 'Asia/Kolkata')-interval '5 minutes' scheduled_for
   from unified_timetable_slots u
   cross join generate_series((now() at time zone 'Asia/Kolkata')::date,(now() at time zone 'Asia/Kolkata')::date+7,interval '1 day') day
   where u.day_of_week=extract(dow from day)
   and (u.section_id=(select academic_section_id from students where user_id=$1)
     or (select id from faculty where user_id=$1)=any(u.staff_ids)
     or exists(select 1 from student_coordinator_sections r where r.user_id=$1 and r.academic_section_id=u.section_id))
   and ((day::date+u.start_time) at time zone 'Asia/Kolkata')-interval '5 minutes'>now()
   order by scheduled_for`,[req.user.sub]),
  pool.query('select id,title,body,scheduled_for from notifications where user_id=$1 and read_at is null and scheduled_for>now() order by scheduled_for limit 100',[req.user.sub])]);
 res.json({notifications:notices.rows,reminders:[...classes.rows.map(r=>({...r,source:'timetable:'+r.source})),...personal.rows.map(r=>({...r,source:'personal:'+r.id}))],serverTime:new Date().toISOString()});
});
notificationsRouter.post('/',async(req,res)=>{
 const p=z.object({title:z.string().trim().min(1).max(160),body:z.string().trim().min(1).max(3000),scheduledFor:z.string().datetime({offset:true}).optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({message:'Enter a reminder title, details and valid time.'});
 if(p.data.scheduledFor && (Date.parse(p.data.scheduledFor)<=Date.now() || Date.parse(p.data.scheduledFor)>Date.now()+366*86400000))return res.status(400).json({message:'Choose a reminder time in the next year.'});
 const {rows}=await pool.query("insert into notifications(user_id,title,body,type,scheduled_for) values($1,$2,$3,'reminder',$4) returning *",[req.user.sub,p.data.title,p.data.body,p.data.scheduledFor||null]);res.status(201).json({notification:rows[0]});
});
notificationsRouter.patch('/:id/read',async(req,res)=>{const {rowCount}=await pool.query('update notifications set read_at=coalesce(read_at,now()) where id=$1 and user_id=$2',[req.params.id,req.user.sub]);if(!rowCount)return res.status(404).json({message:'Notification not found.'});res.json({message:'Marked as read.'});});
