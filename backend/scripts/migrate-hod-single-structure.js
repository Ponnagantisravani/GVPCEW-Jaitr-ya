import {pool} from '../src/config/db.js';
import {readFile} from 'node:fs/promises';
const sql=name=>readFile(new URL('../../database/'+name,import.meta.url),'utf8');
const db=await pool.connect();
try{
 await db.query('begin');
 await db.query("set local lock_timeout='10s'");
 await db.query('lock table syllabus_structures in access exclusive mode');
 const preview=(await db.query(await sql('hod-syllabus-cleanup-preview.sql'))).rows;
 console.log('Duplicate structures to delete:',JSON.stringify(preview,null,2));
 // The user must see a concrete deletion list before running a nonempty cleanup.
 if(preview.length&&!process.argv.includes('--apply-reviewed-cleanup'))throw new Error('Review this list, then rerun with --apply-reviewed-cleanup. No changes applied.');
 await db.query(await sql('hod-syllabus-cleanup.sql'));
 await db.query(await sql('hod-syllabus-single-structure.sql'));
 await db.query('commit');console.log('Single-structure constraint applied; structure version columns removed.');
}catch(error){await db.query('rollback').catch(()=>{});throw error;}finally{db.release();await pool.end();}
