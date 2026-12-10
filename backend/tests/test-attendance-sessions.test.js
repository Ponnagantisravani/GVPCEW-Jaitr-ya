import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL='postgresql://test:test@127.0.0.1/test';
process.env.JWT_SECRET='test-only-secret-with-at-least-32-characters';
const {default:express}=await import('express');
const {default:jwt}=await import('jsonwebtoken');
const {env}=await import('../src/config/env.js');
const {pool}=await import('../src/config/db.js');
const {testAttendanceSessionsRouter}=await import('../src/routes/testAttendanceSessions.js');

test('manual test sessions are visible to any faculty role and protected from students',async()=>{
 const userId='00000000-0000-4000-8000-000000000001',sessionId='00000000-0000-4000-8000-000000000002';
 let roles=['faculty'];const calls=[];
 const sessions=[{id:sessionId,subject_name:'Data Structures',section_label:'3',class_year:'3',session_type:'theory',status:'active',present_count:1,roster_count:8,coordinator_name:'Sravani'}];
 const query=async(sql,args=[])=>{
  calls.push({sql,args});
  if(sql.includes('from users u left join user_roles'))return {rows:[{id:userId,full_name:'Test User',email:'test@gvpcew.ac.in',role:'student',roles}],rowCount:1};
  if(sql.startsWith('select a.id,d.subject_name'))return {rows:sessions,rowCount:sessions.length};
  if(sql.startsWith('select a.id,d.subject_name')&&sql.includes('where a.id=$1'))return {rows:[{...sessions[0],starts_at:new Date(),expires_at:new Date(),coordinator_name:'Sravani'}],rowCount:1};
  if(sql.startsWith('select s.id student_id'))return {rows:[{student_id:'student-id',full_name:'Present Student',roll_number:'101',marked_at:new Date()}],rowCount:1};
  throw new Error('Unexpected SQL '+sql);
 };
 const old=pool.query;pool.query=query;
 const app=express();app.use('/attendance/test-sessions',testAttendanceSessionsRouter);app.use((error,_req,res,_next)=>res.status(error.status||500).json({message:error.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const base='http://127.0.0.1:'+server.address().port+'/attendance/test-sessions',headers={Authorization:'Bearer '+jwt.sign({sub:userId},env.jwtSecret,{expiresIn:'1h'})};
 try{
  let response=await fetch(base+'/faculty/sessions',{headers});assert.equal(response.status,200);let data=await response.json();assert.equal(data.sessions.length,1);assert.equal(data.sessions[0].subject_name,'Data Structures');assert(calls.at(-1).sql.includes('order by (a.status=\'open\''));
  response=await fetch(base+'/faculty/sessions/'+sessionId,{headers});assert.equal(response.status,200);data=await response.json();assert.equal(data.students[0].full_name,'Present Student');
  roles=['student'];response=await fetch(base+'/faculty/sessions',{headers});assert.equal(response.status,403);
 }finally{pool.query=old;server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await pool.end();}
});
