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
  const runPass=async(label)=>{
   for(const name of productionMigrations){
    await client.query('BEGIN');
    try{await client.query(await readFile(new URL('../../database/'+name,import.meta.url),'utf8'));await client.query('COMMIT');}
    catch(error){await client.query('ROLLBACK');throw new Error(`${label}: migration ${name} failed: ${error.message}`,{cause:error});}
   }
  };
  await client.query("select pg_advisory_lock(hashtext('gvpcew-migrations'))");
  try{
   await runPass('Initial migration pass');
   const columns=await client.query("select column_name from information_schema.columns where table_schema='public' and table_name='room_allotments'");
   const names=new Set(columns.rows.map(row=>row.column_name));
   for(const name of ['id','week_start','week_end','published_by','section_ids','cells','published_at','status','timetable_signature','generated_at','updated_at','timetable_version_id'])if(!names.has(name))throw new Error(`Missing room_allotments.${name}`);
   const user=(await client.query("insert into users(full_name,email,password_hash,role) values('Migration test','migration-test@example.invalid','not-a-login-hash','admin') returning id")).rows[0];
   const allotment=(await client.query("insert into room_allotments(week_start,week_end,published_by,section_ids,cells,status,timetable_signature,generated_at,published_at) values('2099-01-05','2099-01-11',$1,'{}','[]','draft','sentinel',now(),null) returning id",[user.id])).rows[0];
   await runPass('Idempotency pass');
   const retained=await client.query('select id,cells,timetable_signature from room_allotments where id=$1',[allotment.id]);
   if(retained.rowCount!==1||retained.rows[0].timetable_signature!=='sentinel')throw new Error('The idempotency pass did not preserve the existing room allotment.');
   const index=await client.query("select 1 from pg_indexes where schemaname='public' and tablename='room_allotments' and indexname='room_allotments_status_week'");
   const fk=await client.query("select 1 from pg_constraint where conrelid='public.room_allotments'::regclass and conname='room_allotments_timetable_version_fk'");
   if(!index.rowCount||!fk.rowCount)throw new Error('Room allotment index or timetable-version foreign key is missing.');
  }finally{await client.query("select pg_advisory_unlock(hashtext('gvpcew-migrations'))");}
  console.log(`PASS: ${productionMigrations.length} production migrations ran twice in a disposable local database; room allotment schema, index, foreign key, and existing row verified.`);
 }finally{await client.end();}
}finally{
 if(connected){if(created)await admin.query(`DROP DATABASE "${databaseName}"`);await admin.end();}
}
