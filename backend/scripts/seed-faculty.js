import {readFile} from 'node:fs/promises';
import {pool} from '../src/config/db.js';
import {normalizeFacultyName,designationFromName} from '../src/services/facultyDirectory.js';
const records=JSON.parse(await readFile(new URL('../seed/faculty.json',import.meta.url),'utf8'));
if(records.length!==31||new Set(records.map(x=>x.serial_no)).size!==31)throw new Error('Seed must contain 31 unique serial numbers.');
const shortForms=records.filter(x=>x.short_form).map(x=>x.short_form.toLowerCase());
if(new Set(shortForms).size!==shortForms.length)throw new Error('Seed contains duplicate short forms.');
if([7,28,29].some(serial=>records.find(x=>x.serial_no===serial)?.short_form!==null))throw new Error('Serial numbers 7, 28 and 29 must keep NULL short forms.');
const db=await pool.connect();
let currentRecord=null;
try{
 await db.query('begin');
 await db.query("select pg_advisory_xact_lock(hashtext('faculty-seed:CSE'))");
 await db.query("insert into departments(name) values('CSE') on conflict(name) do nothing");
 const department=(await db.query("select id from departments where lower(name)='cse' order by created_at limit 1")).rows[0];
 if(!department)throw new Error('Could not find or create CSE department.');
 for(const record of records){
  currentRecord=record;
  const normalized=normalizeFacultyName(record.name);
  const candidates=(await db.query(`select f.id,coalesce(f.full_name,u.full_name) full_name,f.department_id from faculty f left join users u on u.id=f.user_id order by (f.department_id=$1) desc,f.created_at`,[department.id])).rows;
  const existing=candidates.find(row=>normalizeFacultyName(row.full_name)===normalized);
  if(existing){
   await db.query(`update faculty set serial_no=$2,full_name=$3,short_form=$4,department_id=$5,designation=$6,
      normalized_name=$7,active=true,updated_at=now() where id=$1`,[existing.id,record.serial_no,record.name,record.short_form,department.id,designationFromName(record.name),normalized]);
  }else{
   await db.query(`insert into faculty(user_id,department_id,employee_code,full_name,serial_no,short_form,designation,active,normalized_name,created_at,updated_at)
      values(null,$1,null,$2,$3,$4,$5,true,$6,now(),now())`,[department.id,record.name,record.serial_no,record.short_form,designationFromName(record.name),normalized]);
  }
 }
 await db.query('commit');console.log(`Seeded ${records.length} CSE faculty records (idempotent upsert by normalized name).`);
}catch(error){await db.query('rollback').catch(()=>{});console.error('Faculty seed failed:',error.message,{serial_no:currentRecord?.serial_no,name:currentRecord?.name,short_form:currentRecord?.short_form,constraint:error.constraint,detail:error.detail});process.exitCode=1;}finally{db.release();await pool.end();}
