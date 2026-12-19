import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {PDFDocument,StandardFonts} from 'pdf-lib';
process.env.DATABASE_URL='postgresql://test:test@127.0.0.1:5432/test';
process.env.JWT_SECRET='test-only-secret-with-at-least-32-characters';
const {pool}=await import('../src/config/db.js');
const {env}=await import('../src/config/env.js');
const {createApp}=await import('../src/app.js');

test('HOD syllabus PDF upload splits and saves eight semesters in the assignment-sheet schema',async t=>{
 const query=pool.query,connect=pool.connect;
 const userId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',departmentId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 let stored=[],releases=0,subjectInserts=0,documentInserts=0;
 let structure;const structures=new Map(),subjectsByStructure=new Map();
 pool.query=async(sql,values=[])=>{
  if(sql.includes('from users u left join user_roles'))return {rows:[{id:userId,full_name:'HOD test',email:'hod@example.invalid',role:'hod',roles:['hod']}]};
  if(sql.includes('select array('))return {rows:[{department_ids:[departmentId]}]};
  if(sql.includes('select name from departments'))return {rows:[{name:'Electronics and Communication Engineering'}]};
  if(sql.startsWith('select id from syllabus_structures where department_id'))return {rows:[...structures.values()].filter(row=>row.department_id===values[0]&&row.batch===values[1]&&row.program===values[2]&&row.regulation===values[3])};
  if(sql.startsWith('select * from syllabus_structures'))return {rows:structures.has(values[0])?[structures.get(values[0])]:[]};
  if(sql.startsWith('select ss.*,sy.title'))return {rows:subjectsByStructure.get(values[0])||[]};
  if(sql.includes('from syllabus_structures s join departments'))return {rows:[...structures.values()].map(row=>({...row,subject_count:subjectsByStructure.get(row.id)?.length||0,semester_count:8}))};
  return {rows:[],rowCount:0};
 };
 pool.connect=async()=>({query:async(sql,values=[])=>{
  if(sql==='begin'){stored=[];subjectInserts=0;documentInserts=0;}
  if(sql.startsWith('insert into syllabus_structures')){structure={id:values[0],department_id:values[1],program:values[2],regulation:values[3],batch:values[4],status:'draft'};return {rows:[],rowCount:1};}
  if(sql.startsWith('insert into syllabi')){documentInserts++;assert.equal(values.length,9*10,'source and eight split PDFs use one bulk query');return {rows:[],rowCount:9};}
  if(sql.startsWith('insert into semester_subjects')){subjectInserts++;for(let i=0;i<values.length;i+=10)stored.push({year:values[i+1],semester:values[i+2],subject_code:values[i+3],subject_name:values[i+4],type:values[i+5],credits:values[i+6],periods_per_week:values[i+7]});return {rows:stored,rowCount:stored.length};}
  if(sql.startsWith('update syllabus_structures set document_id')){structures.set(structure.id,structure);subjectsByStructure.set(structure.id,stored);return {rows:[structure]};}
  if(sql.startsWith('select id from syllabus_structures where department_id'))return {rows:[...structures.values()].filter(row=>row.department_id===values[0]&&row.batch===values[1]&&row.program===values[2]&&row.regulation===values[3])};
  if(sql.startsWith('select * from syllabus_structures'))return {rows:structures.has(values[0])?[structures.get(values[0])]:[]};
  if(sql.includes('select array('))return {rows:[{department_ids:[departmentId]}]};
  if(sql.includes('exists(select 1 from preference_sheets'))return {rows:[{}]};
  if(sql.startsWith('delete from syllabus_structures')){structures.delete(values[0]);subjectsByStructure.delete(values[0]);}

  return {rows:[],rowCount:0};
 },release(){releases++;}});
 const server=createApp().listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));pool.query=query;pool.connect=connect;await pool.end();});
 const token=jwt.sign({sub:userId},env.jwtSecret,{expiresIn:'5m'}),base=`http://127.0.0.1:${server.address().port}/api`;
 const doc=await PDFDocument.create(),font=await doc.embedFont(StandardFonts.Helvetica),roman=['I','II','III','IV'];
 function addPage(lines){const page=doc.addPage([612,792]);let y=740;for(const line of lines){page.drawText(line,{x:40,y,size:10,font});y-=18;}}
 addPage(['DEPARTMENT OF ELECTRONICS AND COMMUNICATION ENGINEERING','B.Tech. Electronics and Communication Engineering','Course Structure Semester Scheme']);
 for(let term=1;term<=8;term++){const year=Math.ceil(term/2),sem=term%2?1:2,code=`24ECE11${String(term).padStart(2,'0')}PC01`;addPage([`${roman[year-1]} Year - ${roman[sem-1]} Semester`,'Course Structure',`1 ${code} PC Signal Processing 3 1 0 0 4`]);addPage([`${roman[year-1]} Year B.Tech ${roman[sem-1]} Semester`,'Signal Processing',`Course Code: ${code}`,'L-T-P-C 3-1-0-4']);}
 const payload={pdf:Buffer.from(await doc.save()).toString('base64'),fileName:'ece-four-year-syllabus.pdf',program:'B.Tech CSM',batch:'2024-2028',regulation:'Autonomous',departmentId,uploadId:'dddddddd-dddd-4ddd-8ddd-dddddddddddd'};
 const headers={Authorization:`Bearer ${token}`,'X-Portal-Role':'hod','Content-Type':'application/json'};
 let response=await fetch(`${base}/hod/structures/upload`,{method:'POST',headers,body:JSON.stringify(payload)});
 const result=await response.json();assert.equal(response.status,201,JSON.stringify(result));assert.equal(result.semesters,8);assert.equal(result.detected,8);assert.deepEqual([...new Set(stored.map(row=>row.semester))].sort((a,b)=>a-b),[1,2,3,4,5,6,7,8]);
 response=await fetch(`${base}/hod/structures/upload-progress/${payload.uploadId}`,{headers});assert.equal((await response.json()).stage,'Complete');
 assert.equal(subjectInserts,1);assert.equal(documentInserts,1);assert.equal(result.structure.program,'B.Tech CSM');assert.ok(!('version_number' in result.structure));assert.ok(!('version' in result.structure));
 response=await fetch(`${base}/hod/structures/upload`,{method:'POST',headers,body:JSON.stringify(payload)});
 assert.equal(response.status,409);assert.match((await response.json()).message,/already exists. Delete it to upload a new one/);assert.equal(structures.size,1);
 response=await fetch(`${base}/syllabus-structures/${result.structure.id}`,{method:'DELETE',headers});assert.equal(response.status,200,await response.text());assert.equal(structures.size,0);
 response=await fetch(`${base}/hod/structures/upload`,{method:'POST',headers,body:JSON.stringify(payload)});assert.equal(response.status,201);const replacement=await response.json();assert.equal(structures.size,1);
 response=await fetch(`${base}/hod/structures/${replacement.structure.id}/subjects`,{headers});const opened=await response.json();assert.equal(response.status,200);assert.equal(opened.subjects.length,8);
 response=await fetch(`${base}/syllabus-structures/${replacement.structure.id}`,{method:'DELETE'});assert.equal(response.status,401);
});
