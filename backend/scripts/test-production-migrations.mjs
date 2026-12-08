import dotenv from 'dotenv';
import pg from 'pg';
import crypto from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {getSslConfig} from '../src/utils/dbAdmin.js';
import {productionMigrations} from '../src/config/productionMigrations.js';

dotenv.config({path:new URL('../.env',import.meta.url)});
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required to create a disposable local migration test database.');
const source=new URL(process.env.DATABASE_URL);
if(!['localhost','127.0.0.1','[::1]'].includes(source.hostname))throw new Error('Refusing to create a migration test database on a non-local host.');

const databaseName=`gvpcew_migration_test_${crypto.randomBytes(6).toString('hex')}`;
const connection={host:source.hostname,port:Number(source.port||5432),user:decodeURIComponent(source.username),password:decodeURIComponent(source.password),ssl:getSslConfig(process.env.DATABASE_URL,'disable')};
const admin=new pg.Client({...connection,database:'postgres'});
let connected=false,created=false;
try{
 await admin.connect();connected=true;
 await admin.query(`CREATE DATABASE "${databaseName}"`);created=true;
 const client=new pg.Client({...connection,database:databaseName});await client.connect();
 try{
  const runMigrations=async(names,label)=>{
   for(const name of names){
    await client.query('BEGIN');
    try{await client.query(await readFile(new URL('../../database/'+name,import.meta.url),'utf8'));await client.query('COMMIT');}
    catch(error){await client.query('ROLLBACK');throw new Error(`${label}: migration ${name} failed: ${error.message}`,{cause:error});}
   }
  };
  await client.query("select pg_advisory_lock(hashtext('gvpcew-migrations'))");
  try{
   const registryIndex=productionMigrations.indexOf('timetable-rule-registry.sql');
   if(registryIndex<0)throw new Error('The timetable rule registry migration is not registered.');
   await runMigrations(productionMigrations.slice(0,registryIndex),'Prerequisite migration pass');
   const registrySql=await readFile(new URL('../../database/timetable-rule-registry.sql',import.meta.url),'utf8');
   await client.query('BEGIN');await client.query(registrySql);await client.query('ROLLBACK');
   const rolledBack=await client.query("select to_regclass('public.timetable_rule_definitions') relation");
   if(rolledBack.rows[0].relation!==null)throw new Error('The registry migration did not roll back cleanly.');
   await runMigrations([productionMigrations[registryIndex]],'Initial rule registry migration pass');
   await client.query("insert into departments(id,name) values('11111111-1111-1111-1111-111111111111','Migration fixture department') on conflict(id) do nothing");
   await runMigrations(productionMigrations.slice(registryIndex+1),'Remaining migration pass');
   const ruleUser=(await client.query("insert into users(full_name,email,password_hash,role) values('Rule migration test','rule-migration-test@example.invalid','not-a-login-hash','admin') returning id")).rows[0];
   const department=(await client.query("insert into departments(name) values('Rule migration test department') returning id")).rows[0];
   const faculty=(await client.query("insert into faculty(user_id,department_id,employee_code) values($1,$2,'RULE-MIGRATION-1') returning id",[ruleUser.id,department.id])).rows[0];
   await client.query(`insert into teacher_availability(department_id,academic_year,semester_number,faculty_id,availability,updated_by)
    values($1,'2099-2100',6,$2,$3::jsonb,$4)`,[department.id,faculty.id,JSON.stringify({preset:'only',days:[2,3,4,5],timingText:'tue-fri:p2-p6',availableSlots:[[2,2],[3,2]],firstPeriodLimit:2,maxPerWeek:18}),ruleUser.id]);
   await client.query(`insert into generation_rules(department_id,program,academic_year,semester_number,rules,updated_by)
    values($1,'B.Tech CSE','2099-2100',6,$2::jsonb,$3)`,[department.id,JSON.stringify({preferences:{spreadFirstPeriods:'High',noRepeat:'Medium'}}),ruleUser.id]);
   const room=(await client.query("insert into classrooms(room_code,building_name,room_name,room_type) values('RULE-TEST-LAB','Test block','Rule test lab','lab') returning id")).rows[0];
   const venue=(await client.query("insert into lab_venues(venue_name,year_numbers,subject_codes) values('Rule test lab pool',ARRAY[3],ARRAY['RULETEST']) returning id")).rows[0];
   await client.query('insert into lab_venue_rooms(venue_id,classroom_id) values($1,$2)',[venue.id,room.id]);
   const lab=(await client.query('select id from labs where room_id=$1',[room.id])).rows[0];
   await client.query(`insert into lab_courses(lab_id,department_id,program,academic_year,course_code,year_number,semester_number,sections,updated_by)
    values($1,$2,'B.Tech CSE','2099-2100','RULETEST',3,6,ARRAY['A'],$3)`,[lab.id,department.id,ruleUser.id]);
   await runMigrations([productionMigrations[registryIndex]],'Rule registry data backfill and idempotency pass');
   const migrated=await client.query(`select rule_code,params from timetable_rules where department_id=$1 and semester=6 and scope_type='teacher' and scope_ref=$2 order by rule_code`,[department.id,faculty.id]);
   const migratedByCode=Object.fromEntries(migrated.rows.map(row=>[row.rule_code,row.params]));
   if(migrated.rows.length!==2||migratedByCode.first_hour_caps.max_theory!==2||migratedByCode.availability_window.timingText!=='tue-fri:p2-p6')throw new Error('Existing teacher availability values were not migrated exactly once.');
   const oldPreferences=await client.query("select count(*)::int n from timetable_rules where department_id=$1 and params->>'legacy_key' in ('spreadFirstPeriods','noRepeat')",[department.id]);
   if(oldPreferences.rows[0].n!==2)throw new Error('Legacy preference rules were not preserved on repeat migration.');
   const labMapping=await client.query('select main_pool_id,locked from lab_course_rooms where course_id=(select id from lab_courses where course_code=\'RULETEST\')');
   if(labMapping.rowCount!==1||labMapping.rows[0].main_pool_id!==venue.id||labMapping.rows[0].locked!==true)throw new Error('Legacy lab room assignment was not copied to the room-pool table.');
   await runMigrations([productionMigrations[registryIndex]],'Repeated idempotency pass');
   const columns=await client.query("select column_name from information_schema.columns where table_schema='public' and table_name='room_allotments'");
   const names=new Set(columns.rows.map(row=>row.column_name));
   for(const name of ['id','week_start','week_end','published_by','section_ids','cells','published_at','status','timetable_signature','generated_at','updated_at','timetable_version_id'])if(!names.has(name))throw new Error(`Missing room_allotments.${name}`);
   const user=(await client.query("insert into users(full_name,email,password_hash,role) values('Migration test','migration-test@example.invalid','not-a-login-hash','admin') returning id")).rows[0];
   const allotment=(await client.query("insert into room_allotments(week_start,week_end,published_by,section_ids,cells,status,timetable_signature,generated_at,published_at) values('2099-01-05','2099-01-11',$1,'{}','[]','draft','sentinel',now(),null) returning id",[user.id])).rows[0];
   const retained=await client.query('select id,cells,timetable_signature from room_allotments where id=$1',[allotment.id]);
   if(retained.rowCount!==1||retained.rows[0].timetable_signature!=='sentinel')throw new Error('The idempotency pass did not preserve the existing room allotment.');
   const index=await client.query("select 1 from pg_indexes where schemaname='public' and tablename='room_allotments' and indexname='room_allotments_status_week'");
   const fk=await client.query("select 1 from pg_constraint where conrelid='public.room_allotments'::regclass and conname='room_allotments_timetable_version_fk'");
   if(!index.rowCount||!fk.rowCount)throw new Error('Room allotment index or timetable-version foreign key is missing.');
  }finally{await client.query("select pg_advisory_unlock(hashtext('gvpcew-migrations'))");}
  console.log(`PASS: ${productionMigrations.length} production migrations ran in a disposable local database; the rule registry rolled back cleanly, backfilled teacher and lab data, and reran idempotently.`);
 }finally{await client.end();}
}finally{
 if(connected){if(created)await admin.query(`DROP DATABASE "${databaseName}"`);await admin.end();}
}
