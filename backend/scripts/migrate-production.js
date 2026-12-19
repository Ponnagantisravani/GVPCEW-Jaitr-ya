import dotenv from 'dotenv';
import pg from 'pg';
import {readFile} from 'node:fs/promises';
import crypto from 'node:crypto';
import {getSslConfig} from '../src/utils/dbAdmin.js';
import {productionMigrations} from '../src/config/productionMigrations.js';
dotenv.config({path:new URL('../.env',import.meta.url)});
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required.');
const onlyIndex=process.argv.indexOf('--only');
const onlyMigration=onlyIndex>=0?process.argv[onlyIndex+1]:null;
if(onlyIndex>=0&&!onlyMigration)throw new Error('Provide a migration filename after --only.');
const migrationsToRun=onlyMigration?productionMigrations.filter(name=>name===onlyMigration):productionMigrations;
if(onlyMigration&&!migrationsToRun.length)throw new Error(`Unknown migration: ${onlyMigration}`);
const client=new pg.Client({connectionString:process.env.DATABASE_URL,ssl:getSslConfig(process.env.DATABASE_URL)});
let currentMigration='connection setup';
let connected=false;
try{
 await client.connect();
 connected=true;
 await client.query(`create table if not exists schema_migrations (
  name text primary key,
  checksum text not null,
  applied_at timestamptz not null default now()
 )`);
 const ledger=await client.query('select count(*)::int count from schema_migrations');
 if(!onlyMigration&&ledger.rows[0].count===0){
  const completed=await client.query(`select
   to_regclass('public.users') is not null and
   to_regclass('public.room_allotments') is not null and
   to_regclass('public.timetable_schedule_versions') is not null and
   to_regclass('public.timetable_schedule_events') is not null and
   to_regclass('public.labs') is not null and
   to_regclass('public.faculty_directory_archive') is not null as complete`);
  if(completed.rows[0].complete){
   const appliedAt=await client.query('select coalesce(max(created_at),now()) as applied_at from users');
   for(const name of productionMigrations){
    // This migration was added after the legacy schema was already deployed;
    // do not mark it as part of the pre-ledger schema adoption.
    if(['room-facilities.sql','hod-syllabus-versions.sql','hod-syllabus-single-structure.sql','performance-lab-schema.sql','performance-indexes.sql'].includes(name))continue;
    const sql=await readFile(new URL('../../database/'+name,import.meta.url),'utf8');
    const checksum=crypto.createHash('sha256').update(sql).digest('hex');
    await client.query('insert into schema_migrations(name,checksum,applied_at) values($1,$2,$3) on conflict(name) do nothing',[name,checksum,appliedAt.rows[0].applied_at]);
   }
   console.log('Adopted the existing complete schema into the migration ledger.');
  }
 }
 for(const name of migrationsToRun){
  currentMigration=name;
  const sql=await readFile(new URL('../../database/'+name,import.meta.url),'utf8');
  const checksum=crypto.createHash('sha256').update(sql).digest('hex');
  await client.query('begin');
  try{
   // The configured Neon URL may use PgBouncer transaction pooling. A
   // session-level advisory lock can leak onto a pooled server connection;
   // transaction-scoped locks release reliably at COMMIT/ROLLBACK.
   await client.query("select pg_advisory_xact_lock(hashtext('gvpcew-migrations-transactional'))");
   const recorded=await client.query('select checksum from schema_migrations where name=$1',[name]);
   if(recorded.rowCount){
    if(recorded.rows[0].checksum!==checksum)throw new Error('Migration file changed after it was applied. Add a new migration instead of editing an applied file.');
    await client.query('commit');
    continue;
   }
   await client.query(sql);
   await client.query('insert into schema_migrations(name,checksum) values($1,$2)',[name,checksum]);
   await client.query('commit');
  }catch(e){await client.query('rollback');e.message=`Production migration failed at ${currentMigration}: ${e.message}`;throw e;}
 }
 if(!onlyMigration){
  const availabilityReport=await client.query(`select availability_id,source_value,explanation
   from teacher_availability_migration_report where not understood order by availability_id`);
  if(availabilityReport.rowCount){
   console.log(`Teacher availability review needed for ${availabilityReport.rowCount} record(s):`);
   for(const row of availabilityReport.rows)console.log(JSON.stringify(row));
  }else console.log('Teacher availability migration report: all existing records were mapped to the 6 by 7 grid.');
  console.log('Production schema updated without deleting records or loading demo data.');
 }else console.log(`Targeted migration ${onlyMigration} is up to date.`);
}finally{
 if(connected)await client.end();
}
