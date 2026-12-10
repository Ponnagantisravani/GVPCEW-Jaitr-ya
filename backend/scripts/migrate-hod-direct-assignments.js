import dotenv from 'dotenv';
import pg from 'pg';
import {readFile} from 'node:fs/promises';
import {getSslConfig} from '../src/utils/dbAdmin.js';

dotenv.config({path:new URL('../.env',import.meta.url)});
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required.');
const client=new pg.Client({connectionString:process.env.DATABASE_URL,ssl:getSslConfig(process.env.DATABASE_URL)});
try{
 await client.connect();
 await client.query("select pg_advisory_lock(hashtext('gvpcew-migrations'))");
 await client.query('begin');
 try{
  await client.query(await readFile(new URL('../../database/hod-direct-assignments.sql',import.meta.url),'utf8'));
  await client.query('commit');
  console.log('Direct HOD assignments migration applied.');
 }catch(error){await client.query('rollback');throw error;}
}finally{
 await client.query("select pg_advisory_unlock(hashtext('gvpcew-migrations'))").catch(()=>{});
 await client.end();
}
