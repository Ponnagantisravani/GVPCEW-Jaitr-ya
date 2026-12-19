import {writeFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import jwt from 'jsonwebtoken';
import {pool} from '../src/config/db.js';
import {env} from '../src/config/env.js';
import {createApp} from '../src/app.js';

const label=process.argv[2]||'current';
if(!/^[a-z-]+$/.test(label))throw new Error('Use a simple report label.');
const common=role=>[
 ['Dashboard',`/dashboard?role=${role}`],['Subjects','/subjects'],['Notices','/notices'],['Events','/events'],['Notifications','/notifications'],
 ['Timetable',role==='student'?'/timetables/student':role==='faculty'?'/timetables/faculty':role==='academic_coordinator'?'/timetables/coordinator':'/timetable']
];
const extras={admin:[['Users','/users'],['Academic setup','/management/catalog'],['Reports','/management/reports'],['Student directory','/students/directory']],
 academic_coordinator:[['Academic setup','/management/catalog'],['Reports','/management/reports'],['Assignment sheets','/assignment-sheets'],['Coordinator inbox','/hod/coordinator-submissions']],
 hod:[['Syllabus list','/hod/structures'],['HOD catalog','/hod/catalog'],['Preference sheets','/hod/sheets'],['HOD overview','/hod/overview']],
 faculty:[['Faculty workspace','/faculty/workspace'],['Subject preferences','/hod/faculty/preferences']],
 student:['dashboard','profile','attendance','marks','assignments','leave-requests','faculty'].map(path=>['Student '+path,'/students/'+path]),
 student_coordinator:[['Student dashboard','/students/dashboard'],['Student profile','/students/profile']]};
if(label!=='before'){
 extras.admin=extras.admin.map(([page,path])=>[page,page==='Student directory'?'/students':path]);
 extras.admin.push(['Faculty directory','/faculty']);
 extras.academic_coordinator.push(['Rooms and Labs','/lab-setup']);
 for(const role of Object.keys(extras))extras[role].push(['Syllabus publications','/syllabi'],['Academic calendar','/academic-documents/calendar'],['Exam schedule','/academic-documents/exams']);
}
let server;
try{
 const users=(await pool.query(`select u.id,array_agg(r.role) roles from users u join user_roles r on r.user_id=u.id where u.active group by u.id order by u.id`)).rows;
 server=createApp().listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const results=[];
 for(const role of Object.keys(extras)){
  const user=users.find(user=>user.roles.includes(role));if(!user){results.push({role,missingAccount:true});continue;}
  const headers={Authorization:'Bearer '+jwt.sign({sub:user.id},env.jwtSecret,{expiresIn:'15m'}),'X-Portal-Role':role};
  let departmentId;
  for(const [page,sourcePath] of [...common(role),...extras[role]]){
   const path=sourcePath==='/lab-setup'&&departmentId?sourcePath+'?departmentId='+departmentId:sourcePath;
   const started=performance.now();
   try{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api${path}`,{headers,signal:AbortSignal.timeout(60000)});
    const body=await response.arrayBuffer();
    if(path==='/management/catalog'&&response.ok){try{departmentId=JSON.parse(new TextDecoder().decode(body)).departments?.[0]?.id;}catch{}}
    results.push({role,page,path,status:response.status,queries:Number(response.headers.get('x-db-query-count')),ms:+(performance.now()-started).toFixed(1),bytes:body.byteLength});
   }catch(error){results.push({role,page,path,error:error.name});}
  }
 }
 await writeFile(new URL('../../docs/performance-'+label+'.json',import.meta.url),JSON.stringify({label,database:new URL(env.databaseUrl).hostname,notes:'Read-only HTTP profile, one available account per role. Before excludes Labs GET because the original loader writes schema/data. After adds supplemental pages and corrects the directory probe path; these have no comparable before sample.',results},null,2));
 console.log('Profile written:',label,results.length,'requests.');
}finally{if(server)await new Promise(resolve=>server.close(resolve));await pool.end();}
