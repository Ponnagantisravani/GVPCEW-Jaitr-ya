import dotenv from 'dotenv';
import pg from 'pg';
import {readFile} from 'node:fs/promises';
import {getSslConfig} from '../src/utils/dbAdmin.js';
import {productionMigrations} from '../src/config/productionMigrations.js';
dotenv.config({path:new URL('../.env',import.meta.url)});
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required.');
const client=new pg.Client({connectionString:process.env.DATABASE_URL,ssl:getSslConfig(process.env.DATABASE_URL)});
let currentMigration='connection setup';
let connected=false;
try{
 await client.connect();
 connected=true;
 await client.query("select pg_advisory_lock(hashtext('gvpcew-migrations'))");
 for(const name of productionMigrations){
  currentMigration=name;
  await client.query('begin');
  try{
   await client.query(await readFile(new URL('../../database/'+name,import.meta.url),'utf8'));
   await client.query('commit');
  }catch(e){await client.query('rollback');e.message=`Production migration failed at ${currentMigration}: ${e.message}`;throw e;}
 }
 console.log('Production schema updated without deleting records or loading demo data.');
}finally{
 if(connected){try{await client.query("select pg_advisory_unlock(hashtext('gvpcew-migrations'))");}finally{await client.end();}}
}
