import dotenv from 'dotenv';
import bcrypt from 'bcrypt';
import {pool} from '../src/config/db.js';
import {assertSafeDatabaseTarget} from './database-target-safety.js';

dotenv.config({path:new URL('../.env',import.meta.url)});
assertSafeDatabaseTarget(process.env.DATABASE_URL);
const password=process.env.TEST_ACCOUNTS_PASSWORD;
if(!password||password.length<8)throw new Error('Set TEST_ACCOUNTS_PASSWORD (at least 8 characters) in backend/.env.');
const accounts=[
 {name:'Sravani',email:'324103210170.sravani@gvpcew.ac.in',roll:'324103210170',roles:['student_coordinator','faculty']},
 {name:'Neelam',email:'324103210147.neelam@gvpcew.ac.in',roll:'324103210147',roles:['student_coordinator']},
 {name:'Sarvani',email:'324103210134.sarvani@gvpcew.ac.in',roll:'324103210134',roles:['student_coordinator']}
];

async function seed(){
 const client=await pool.connect();
 try{
  await client.query('begin');
  await client.query("select pg_advisory_xact_lock(hashtext('gvpcew-test-accounts-seed'))");
  const hash=await bcrypt.hash(password,12);
  for(const account of accounts){
   const user=(await client.query(`insert into users(full_name,email,password_hash,role,active)
    values($1,$2,$3,'student',true)
    on conflict(email) do update set full_name=excluded.full_name,password_hash=excluded.password_hash,role='student',active=true
    returning id`,[account.name,account.email,hash])).rows[0];
   const student=(await client.query(`select id,academic_section_id,department_id from students where user_id=$1 or roll_number=$2
    order by (user_id=$1) desc limit 1 for update`,[user.id,account.roll])).rows[0];
   if(student?.id){
    if(!(await client.query('select 1 from students where user_id=$1 and roll_number=$2',[user.id,account.roll])).rowCount){
     throw new Error(`The roll number ${account.roll} is linked to a different user; resolve that account before seeding.`);
    }
    if(!student.academic_section_id)throw new Error(`Assign an academic section to ${account.email} before seeding coordinator access.`);
   }else{
    throw new Error(`Student roster row ${account.roll} was not found. Import or assign this student to a class before seeding coordinator access.`);
   }
   for(const role of account.roles)await client.query('insert into user_roles(user_id,role) values($1,$2) on conflict(user_id,role) do nothing',[user.id,role]);
   await client.query('insert into student_coordinator_sections(user_id,academic_section_id) values($1,$2) on conflict do nothing',[user.id,student.academic_section_id]);
   if(account.roles.includes('faculty')){
    if(!student.department_id)throw new Error(`Department is missing for ${account.email}; assign the student's department first.`);
    await client.query(`insert into faculty(user_id,employee_code,department_id)
     values($1,$2,$3) on conflict(user_id) do update set department_id=coalesce(faculty.department_id,excluded.department_id)`,[user.id,'TEST-FACULTY-'+account.roll,student.department_id]);
   }
  }
  await client.query('commit');
  console.log('Seeded the three local test accounts and their requested portal roles. Passwords were not logged.');
 }catch(error){await client.query('rollback').catch(()=>{});throw error;}finally{client.release();}
}
seed().catch(error=>{console.error(error.message);process.exitCode=1;}).finally(()=>pool.end());
