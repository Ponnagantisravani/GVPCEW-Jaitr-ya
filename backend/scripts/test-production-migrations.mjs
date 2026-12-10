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
   const cleanupIndex=productionMigrations.indexOf('faculty-master-cleanup.sql');
   if(cleanupIndex<0)throw new Error('The faculty directory migration is not registered.');
   const seedsIndex=productionMigrations.indexOf('timetable-cse-rule-seeds.sql');
   if(seedsIndex<0||seedsIndex<=cleanupIndex)throw new Error('The CSE timetable rule seed migration must run after the faculty directory migration.');
   await runMigrations(productionMigrations.slice(0,registryIndex),'Prerequisite migration pass');
   const registrySql=await readFile(new URL('../../database/timetable-rule-registry.sql',import.meta.url),'utf8');
   await client.query('BEGIN');await client.query(registrySql);await client.query('ROLLBACK');
   const rolledBack=await client.query("select to_regclass('public.timetable_rule_definitions') relation");
   if(rolledBack.rows[0].relation!==null)throw new Error('The registry migration did not roll back cleanly.');
   await runMigrations([productionMigrations[registryIndex]],'Initial rule registry migration pass');
   await client.query("insert into departments(id,name) values('11111111-1111-1111-1111-111111111111','Computer Science Engineering Migration Test') on conflict(id) do nothing");
   await runMigrations(productionMigrations.slice(registryIndex+1,cleanupIndex),'Migrations before faculty directory');
   const existingUser=(await client.query("insert into users(full_name,email,password_hash,role) values('Prof. M. Sashi','existing-sashi@example.invalid','existing-auth-hash','faculty') returning id")).rows[0];
   await client.query("insert into user_roles(user_id,role) values($1,'faculty'),($1,'admin')",[existingUser.id]);
   const existingFaculty=(await client.query("insert into faculty(user_id,department_id,employee_code) values($1,'11111111-1111-1111-1111-111111111111','EXISTING-SASHI') returning id",[existingUser.id])).rows[0];
   await runMigrations([productionMigrations[cleanupIndex]],'Initial faculty directory migration pass');
  const cleanupSql=await readFile(new URL('../../database/faculty-master-cleanup.sql',import.meta.url),'utf8');
  const expectedFaculty=[...cleanupSql.matchAll(/^\s*\('([^']+)',(NULL|'[^']*')/gm)].map(match=>({
   name:match[1],shortForm:match[2]==='NULL'?null:match[2].slice(1,-1)
  }));
  if(expectedFaculty.length===0)throw new Error('The official faculty directory could not be read from its migration.');
  const preserved=await client.query(`select f.id,f.department_id,u.password_hash,array_agg(ur.role order by ur.role) roles
   from faculty f join users u on u.id=f.user_id left join user_roles ur on ur.user_id=u.id
   where f.id=$1 group by f.id,u.password_hash`,[existingFaculty.id]);
  if(preserved.rowCount!==1||preserved.rows[0].department_id!=='11111111-1111-1111-1111-111111111111'||preserved.rows[0].password_hash!=='existing-auth-hash'||preserved.rows[0].roles.join(',')!=='admin,faculty')
   throw new Error('The faculty migration changed an existing department assignment, credential, role, or faculty id.');
  const countDirectoryProfiles=async()=>Number((await client.query(`select count(*)::int n from faculty f join users u on u.id=f.user_id
   where u.full_name=any($1::text[])`,[expectedFaculty.map(person=>person.name)])).rows[0].n);
  const initialDirectoryCount=await countDirectoryProfiles();
  if(initialDirectoryCount!==expectedFaculty.length)throw new Error('The first faculty migration pass did not create every official directory profile.');
  const initialFacultyCount=Number((await client.query('select count(*)::int n from faculty')).rows[0].n);
  const initialStubCount=Number((await client.query("select count(*)::int n from users where email like '%@faculty.invalid'")).rows[0].n);
  await client.query('alter table faculty add constraint migration_test_faculty_composite_key unique(id,employee_code)');
  await client.query(`create table migration_test_faculty_reference(
   faculty_id uuid not null, employee_code text not null,
   foreign key(faculty_id,employee_code) references faculty(id,employee_code))`);
  const outsiderUser=(await client.query("insert into users(full_name,email,password_hash,role) values('Outside Directory Test','outside-directory@example.invalid','test-hash','faculty') returning id")).rows[0];
  const outsiderFaculty=(await client.query("insert into faculty(user_id,department_id,employee_code) values($1,null,'OUTSIDE-TEST') returning id",[outsiderUser.id])).rows[0];
  await client.query('insert into migration_test_faculty_reference(faculty_id,employee_code) values($1,\'OUTSIDE-TEST\')',[outsiderFaculty.id]);
  await runMigrations(['faculty-master-cleanup.sql'],'Repeated faculty directory migration pass');
  if(await countDirectoryProfiles()!==initialDirectoryCount||Number((await client.query('select count(*)::int n from faculty')).rows[0].n)!==initialFacultyCount+1||Number((await client.query("select count(*)::int n from users where email like '%@faculty.invalid'")).rows[0].n)!==initialStubCount)
   throw new Error('Rerunning the faculty migration created duplicate faculty profiles.');
  const archivedReference=await client.query('select id,active from faculty where id=$1',[outsiderFaculty.id]);
  const archiveRecord=await client.query('select faculty_id from faculty_directory_archive where faculty_id=$1',[outsiderFaculty.id]);
  if(archivedReference.rowCount!==1||archivedReference.rows[0].active||archiveRecord.rowCount!==1)
   throw new Error('A faculty profile with a composite foreign-key reference was deleted instead of archived.');
  const directoryRows=await client.query(`select u.full_name,f.short_form,f.department_id from faculty f join users u on u.id=f.user_id
   where u.full_name=any($1::text[]) order by u.full_name`,[expectedFaculty.map(person=>person.name)]);
  for(const expected of expectedFaculty){
   const row=directoryRows.rows.find(person=>person.full_name===expected.name);
   if(!row||row.short_form!==expected.shortForm)throw new Error(`Official faculty name or short form changed: ${expected.name}`);
   if(expected.name!=='Prof. M. Sashi'&&row.department_id!==null)throw new Error(`New directory-only faculty profile received a department: ${expected.name}`);
  }
  const invalidDepartments=await client.query(`select count(*)::int n from faculty f join users u on u.id=f.user_id
   where u.full_name=any($1::text[]) and f.department_id is not null
   and not exists(select 1 from departments d where d.id=f.department_id)`,[expectedFaculty.map(person=>person.name)]);
  if(invalidDepartments.rows[0].n!==0)throw new Error('An official faculty directory profile has an invalid department reference.');
  const seedFaculty=(await client.query("update faculty f set department_id='11111111-1111-1111-1111-111111111111' from users u where u.id=f.user_id and u.full_name='Mrs. B. Devi' returning f.id")).rows[0];
  if(!seedFaculty)throw new Error('The CSE rule seed test could not find Mrs. B. Devi in the faculty directory.');
  await client.query("insert into academic_sections(department_id,year_number,semester_number,section_name,academic_year) values('11111111-1111-1111-1111-111111111111',3,6,'A','2099-2100')");
  await runMigrations([productionMigrations[seedsIndex]],'Initial CSE timetable rule seed migration pass');
  const seededRules=await client.query("select rule_code,params from timetable_rules where department_id='11111111-1111-1111-1111-111111111111' and academic_year='2099-2100' and scope_type='teacher' and scope_ref=$1 order by rule_code",[seedFaculty.id]);
  const seededByCode=Object.fromEntries(seededRules.rows.map(row=>[row.rule_code,row.params]));
  if(seededByCode.first_hour_caps?.max_total!==1||!seededByCode.no_back_to_back||!seededByCode.one_lab_per_day)throw new Error('The CSE reference teacher rules were not seeded with their expected limits.');
  const seededCore=await client.query("select rule_code from timetable_rules where department_id='11111111-1111-1111-1111-111111111111' and academic_year='2099-2100'");
  const coreCodes=new Set(seededCore.rows.map(row=>row.rule_code));
  for(const code of ['lab_continuous','cross_year_busy','elective_sync','library_once','lunch_shift'])if(!coreCodes.has(code))throw new Error(`The CSE seed migration omitted ${code}.`);
  const seededCount=seededRules.rowCount;
  await runMigrations([productionMigrations[seedsIndex]],'Repeated CSE timetable rule seed migration pass');
  const repeatedSeedCount=Number((await client.query("select count(*)::int n from timetable_rules where department_id='11111111-1111-1111-1111-111111111111' and academic_year='2099-2100' and scope_type='teacher' and scope_ref=$1",[seedFaculty.id])).rows[0].n);
  if(repeatedSeedCount!==seededCount)throw new Error('The CSE timetable seed migration duplicated rules on rerun.');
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
   await client.query("update lab_courses set periods_per_week=3 where course_code='RULETEST'");
   await runMigrations(['lab-course-review.sql'],'Repeated lab setup migration pass');
   const savedLabBlocks=await client.query("select periods_per_week from lab_courses where course_code='RULETEST'");
   if(savedLabBlocks.rows[0]?.periods_per_week!==3)throw new Error('Rerunning lab setup migrations overwrote the coordinator-saved lab block count.');
   await runMigrations([productionMigrations[registryIndex]],'Rule registry data backfill and idempotency pass');
   const migrated=await client.query(`select rule_code,params from timetable_rules where department_id=$1 and semester=6 and scope_type='teacher' and scope_ref=$2 order by rule_code`,[department.id,faculty.id]);
   const migratedByCode=Object.fromEntries(migrated.rows.map(row=>[row.rule_code,row.params]));
   if(migrated.rows.length!==2||migratedByCode.first_hour_caps.max_theory!==2||migratedByCode.availability_window.timingText!=='tue-fri:p2-p6')throw new Error('Existing teacher availability values were not migrated exactly once.');
   const oldPreferences=await client.query("select count(*)::int n from timetable_rules where department_id=$1 and params->>'legacy_key' in ('spreadFirstPeriods','noRepeat')",[department.id]);
   if(oldPreferences.rows[0].n!==2)throw new Error('Legacy preference rules were not preserved on repeat migration.');
   const labMapping=await client.query('select main_pool_id,locked from lab_course_rooms where course_id=(select id from lab_courses where course_code=\'RULETEST\')');
   if(labMapping.rowCount!==1||labMapping.rows[0].main_pool_id!==venue.id||labMapping.rows[0].locked!==true)throw new Error('Legacy lab room assignment was not copied to the room-pool table.');
   await runMigrations([productionMigrations[registryIndex]],'Repeated idempotency pass');
   const seedIndexCheck=await client.query("select 1 from pg_indexes where schemaname='public' and indexname='timetable_rules_seed_key'");
   if(!seedIndexCheck.rowCount)throw new Error('The rule registry is missing its idempotent seed key index.');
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
  console.log(`PASS: ${productionMigrations.length} production migrations ran in a disposable local database; faculty department, id, credentials and roles were preserved, composite references were archived, official names and short forms stayed intact, and the migration reran without duplicates; the rule registry also rolled back cleanly and reran idempotently.`);
 }finally{await client.end();}
}finally{
 if(connected){if(created)await admin.query(`DROP DATABASE "${databaseName}"`);await admin.end();}
}
