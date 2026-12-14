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
   const rulesV2Index=productionMigrations.indexOf('timetable-rules-v2.sql');
   if(rulesV2Index<0||rulesV2Index<=cleanupIndex)throw new Error('The Step 2 rules migration must follow the faculty directory migration.');
   // Versioned schedule tables require room structures, while room restrictions
   // require the event tables. Apply the room base migration first, then the
   // event migration, then room restrictions and reservation backfill.
   const scheduleIndex=productionMigrations.indexOf('timetable-schedule-versions.sql');
   const roomIndex=productionMigrations.indexOf('room-allotments.sql');
   const reservationIndex=productionMigrations.indexOf('timetable-reservations.sql');
   const restrictionIndex=productionMigrations.indexOf('room-restrictions.sql');
   if(roomIndex<0||scheduleIndex<0||reservationIndex<0||restrictionIndex<0||roomIndex>scheduleIndex||scheduleIndex>restrictionIndex||restrictionIndex>reservationIndex)throw new Error('Timetable, room, and reservation migrations are not in dependency order.');
   const initialMigrations=[...productionMigrations];
  const stepMigrations=['timetable-rules-v2.sql','rooms-labs-step3.sql','lab-setup-hod-sync.sql','timetable-node-api.sql','timetable-teacher-rules-ui.sql','timetable-teacher-rule-limits.sql'];
  const tableOwners=new Map();
  for(const name of stepMigrations){
   const sql=await readFile(new URL('../../database/'+name,import.meta.url),'utf8');
   for(const match of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?["`]?([a-z_][a-z0-9_]*)/ig)){
    const table=match[1].toLowerCase(),previous=tableOwners.get(table);
    if(previous)throw new Error(`Duplicate table definition for ${table} in ${previous} and ${name}.`);
    tableOwners.set(table,name);
   }
  }
  console.log(`PASS: no duplicate table definitions across ${stepMigrations.join(', ')}.`);
   await runMigrations(initialMigrations.slice(0,initialMigrations.indexOf('timetable-rule-registry.sql')),'Prerequisite migration pass');
   const registrySql=await readFile(new URL('../../database/timetable-rule-registry.sql',import.meta.url),'utf8');
   await client.query('BEGIN');await client.query(registrySql);await client.query('ROLLBACK');
   const rolledBack=await client.query("select to_regclass('public.timetable_rule_definitions') relation");
   if(rolledBack.rows[0].relation!==null)throw new Error('The registry migration did not roll back cleanly.');
   await runMigrations([productionMigrations[registryIndex]],'Initial rule registry migration pass');
   await client.query("insert into departments(id,name) values('11111111-1111-1111-1111-111111111111','Migration fixture department') on conflict(id) do nothing");
   await runMigrations(initialMigrations.slice(initialMigrations.indexOf('timetable-rule-registry.sql')+1,initialMigrations.indexOf('faculty-master-cleanup.sql')),'Migrations before faculty directory');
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
   const cse=(await client.query("insert into departments(name) values('Computer Science Engineering') on conflict(name) do update set name=excluded.name returning id")).rows[0];
   await client.query(`insert into timetable_active_semesters(department_id,program,academic_year,year_number,semester_number)
    values($1,'B.Tech','2099-2100',1,2),($1,'B.Tech','2099-2100',2,4),($1,'B.Tech','2099-2100',3,6),($1,'B.Tech','2099-2100',4,8) on conflict do nothing`,[cse.id]);
   await client.query(`insert into classrooms(room_code,building_name,room_name,room_type,capacity) values
    ('STEP2-CSLAB1','Test block','CSLAB1','lab',60),('STEP2-CSLAB2','Test block','CSLAB2','lab',60),
    ('STEP2-CSLAB3','Test block','CSLAB3','lab',60),('STEP2-CSLAB4','Test block','CSLAB4','lab',60),
    ('STEP2-PROJECTS','Test block','Projects Lab','projects_lab',60) on conflict(room_code) do nothing`);
   await client.query(`insert into lab_venue_rooms(venue_id,classroom_id)
    select v.id,c.id from lab_venues v join classrooms c on
     (v.venue_name='CSLAB1 + CSLAB2' and c.room_code in ('STEP2-CSLAB1','STEP2-CSLAB2')) or
     (v.venue_name='CSLAB3 + CSLAB4' and c.room_code in ('STEP2-CSLAB3','STEP2-CSLAB4')) or
     (v.venue_name='Projects Lab' and c.room_code='STEP2-PROJECTS') on conflict do nothing`);
   const cseLab=(await client.query("select id from labs where room_id=(select id from classrooms where room_code='STEP2-CSLAB1')")).rows[0];
   await client.query(`insert into lab_courses(lab_id,department_id,program,academic_year,course_code,year_number,semester_number,sections)
    values($1,$2,'B.Tech CSE','2099-2100','CNS Lab',3,6,ARRAY['A','B','C','D']),
     ($1,$2,'B.Tech CSE','2099-2100','OOSE Lab',3,6,ARRAY['A','B','C','D']),
     ($1,$2,'B.Tech CSE','2099-2100','ML Lab',3,6,ARRAY['A','B','C','D']),
     ($1,$2,'B.Tech CSE','2099-2100','Algorithms Lab Through C',2,4,ARRAY['A','B','C','D']),
     ($1,$2,'B.Tech CSE','2099-2100','DBMS Lab',2,4,ARRAY['A','B','C','D']),
     ($1,$2,'B.Tech CSE','2099-2100','MERN Stack Lab',2,4,ARRAY['A','B','C','D'])`,[cseLab.id,cse.id]);
   await runMigrations(initialMigrations.slice(cleanupIndex+1),'Step 2 database and rules migration pass');
   const migratedAvailability=await client.query(`select availability,legacy_availability,day_period_matrix
    from teacher_availability where faculty_id=$1 and academic_year='2099-2100' and semester_number=6`,[faculty.id]);
   if(migratedAvailability.rowCount!==1||JSON.stringify(migratedAvailability.rows[0].availability)!==JSON.stringify(migratedAvailability.rows[0].legacy_availability))
    throw new Error('The Step 2 migration did not preserve every legacy availability value.');
   const matrix=migratedAvailability.rows[0].day_period_matrix;
   if(Object.keys(matrix).length!==6||Object.values(matrix).some(day=>Object.keys(day).length!==7))throw new Error('The availability matrix is not six days by seven periods.');
   const unresolvedAvailability=await client.query('select availability_id,source_value,explanation from teacher_availability_migration_report where not understood');
   console.log(`Availability migration review report: ${unresolvedAvailability.rowCount} record(s) need review.`);
   for(const row of unresolvedAvailability.rows)console.log(JSON.stringify(row));
   const seededSpecials=await client.query('select name,year_of_study,semester,periods_per_week,placement from special_periods where department_id=$1 and academic_year=$2 order by year_of_study,name',[cse.id,'2099-2100']);
   const libraryRows=seededSpecials.rows.filter(row=>row.name==='Library');
   if(libraryRows.length!==4||[1,2,3,4].some(year=>!libraryRows.some(row=>row.year_of_study===year&&row.periods_per_week===1&&['not_first_hour','not_at_8_40'].includes(typeof row.placement==='object'?row.placement?.kind:String(row.placement||'').toLowerCase()))))throw new Error('Every year must have a once-weekly Library period that avoids 8:40.');
   console.log('PASS: Library is seeded once weekly and avoids the first period for all four years.');
   const labPoolDefaults=await client.query(`select l.course_code,main.venue_name main_pool,alt.venue_name alternate_pool,l.alternate_max_sections,l.section_pool_overrides
    from lab_course_rooms l join lab_venues main on main.id=l.main_pool_id left join lab_venues alt on alt.id=l.alternate_pool_id
    where l.department_id=$1 and l.academic_year=$2 order by l.course_code`,[cse.id,'2099-2100']);
   if(labPoolDefaults.rowCount!==6)throw new Error(`Expected six reference lab-course mappings, found ${labPoolDefaults.rowCount}.`);
   const dbms=labPoolDefaults.rows.find(row=>row.course_code==='DBMS Lab');
   const algorithms=labPoolDefaults.rows.find(row=>row.course_code==='Algorithms Lab Through C');
   const oose=labPoolDefaults.rows.find(row=>row.course_code==='OOSE Lab');
   if(dbms?.alternate_pool!=='Projects Lab'||dbms.alternate_max_sections!==2||algorithms?.alternate_pool!=='CSLAB3 + CSLAB4'||oose?.section_pool_overrides.C===undefined)
    throw new Error('Reference main/alternate lab-pool settings were not seeded correctly.');
   const seededRules=await client.query('select rule_code,count(*)::int n from timetable_rules where department_id=$1 and academic_year=$2 group by rule_code',[cse.id,'2099-2100']);
   const ruleCatalog=await client.query('select * from timetable_rule_definitions order by code');
   if(!ruleCatalog.rowCount||ruleCatalog.rows.some(row=>!['strict','preferred','ignored'].includes(row.default_mode)||!Number.isFinite(Number(row.default_weight))))throw new Error('The rule catalog is missing a valid default mode or weight.');
   console.log(`PASS: ${ruleCatalog.rowCount} rule catalog defaults; codes: ${ruleCatalog.rows.map(row=>row.code).join(', ')}.`);
   if(!seededRules.rowCount||!seededRules.rows.some(row=>row.rule_code==='first_hour_caps'))throw new Error('The CSE semester rule defaults were not seeded.');
   const missingRuleTeachers=await client.query('select lookup_name from timetable_rule_seed_issues where department_id=$1 and academic_year=$2 order by lookup_name',[cse.id,'2099-2100']);
   console.log(`Rule seed report: ${seededRules.rows.reduce((sum,row)=>sum+row.n,0)} rule instance(s); ${missingRuleTeachers.rowCount} teacher name(s) had no matching faculty id.`);
   for(const row of missingRuleTeachers.rows)console.log(`Unresolved teacher rule name: ${row.lookup_name}`);
   await runMigrations(['timetable-rules-v2.sql'],'Repeated Step 2 seed idempotency pass');
   if(Number((await client.query('select count(*)::int n from special_periods where department_id=$1 and academic_year=$2',[cse.id,'2099-2100'])).rows[0].n)!==7)
    throw new Error('Rerunning Step 2 duplicated the seeded special periods.');
   const v2Down=await readFile(new URL('../../database/timetable-rules-v2.down.sql',import.meta.url),'utf8');
   await client.query('BEGIN');await client.query(v2Down);await client.query('COMMIT');
   const downCheck=await client.query("select to_regclass('public.special_periods') special_periods, to_regclass('public.timetable_drafts') drafts");
   if(downCheck.rows[0].special_periods!==null||downCheck.rows[0].drafts!==null)throw new Error('The Step 2 migration did not roll back cleanly.');
   await runMigrations(['timetable-rules-v2.sql'],'Step 2 migration reapply after rollback');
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
   await runMigrations(initialMigrations,'Full production migration idempotency pass');
  }finally{await client.query('ROLLBACK').catch(()=>{});await client.query("select pg_advisory_unlock(hashtext('gvpcew-migrations'))");}
  console.log(`PASS: ${productionMigrations.length} production migrations ran from empty and all ${productionMigrations.length} replayed cleanly; faculty department, id, credentials and roles were preserved, composite references were archived, official names and short forms stayed intact, and the rule registry rolled back and reran idempotently.`);
 }finally{await client.end();}
}finally{
 if(connected){if(created)await admin.query(`DROP DATABASE "${databaseName}"`);await admin.end();}
}
