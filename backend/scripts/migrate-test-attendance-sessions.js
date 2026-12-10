import dotenv from 'dotenv';
import pg from 'pg';
import {readFile} from 'node:fs/promises';
import {getSslConfig} from '../src/utils/dbAdmin.js';
import {assertSafeDatabaseTarget} from './database-target-safety.js';

dotenv.config({path:new URL('../.env',import.meta.url)});
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL required');
assertSafeDatabaseTarget(process.env.DATABASE_URL);
const client=new pg.Client({connectionString:process.env.DATABASE_URL,ssl:getSslConfig(process.env.DATABASE_URL)});
let transaction=false;
try{
  await client.connect();
  await client.query('begin');transaction=true;
  await client.query("select pg_advisory_xact_lock(hashtext('gvpcew-migrations'))");
  await client.query(await readFile(new URL('../../database/test-attendance-sessions.sql',import.meta.url),'utf8'));
  await client.query('commit');transaction=false;
  console.log('Manual test attendance migration applied.');
}catch(error){if(transaction)await client.query('rollback').catch(()=>{});throw error;}
finally{await client.end();}
