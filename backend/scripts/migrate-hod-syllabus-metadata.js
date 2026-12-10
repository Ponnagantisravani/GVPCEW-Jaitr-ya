import dotenv from 'dotenv';
import pg from 'pg';
import {readFile} from 'node:fs/promises';
import {getSslConfig} from '../src/utils/dbAdmin.js';

dotenv.config({path:new URL('../.env',import.meta.url)});
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is missing in backend/.env');
const db=new pg.Client({connectionString:process.env.DATABASE_URL,ssl:getSslConfig(process.env.DATABASE_URL,process.env.DATABASE_SSL_MODE||'')});
try{
 await db.connect();
 await db.query("select pg_advisory_lock(hashtext('gvpcew-migrations'))");
 await db.query('begin');
 try{
  await db.query(await readFile(new URL('../../database/hod-syllabus-metadata.sql',import.meta.url),'utf8'));
  await db.query('commit');
 }catch(error){await db.query('rollback');throw error;}
 console.log('HOD syllabus metadata migration applied.');
}finally{
 try{await db.query("select pg_advisory_unlock(hashtext('gvpcew-migrations'))");}catch{}
 await db.end();
}
