import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {pool} from '../src/config/db.js';
import {allowedSections} from '../src/services/academicAccess.js';

// EXPLAIN without ANALYZE checks columns/types/indexes without executing writes.
const files=['routes/hod.js','services/syllabusStructureStorage.js','services/academicAccess.js'];
const queries=[],skipped=[];
try{
 const identity=(await pool.query('select current_database() database,current_schema() schema')).rows[0];
 console.log('Database:',identity);
 console.log('Structures:',(await pool.query('select id,program,batch,regulation,department_id from syllabus_structures order by created_at')).rows);
 for(const file of files){
  const source=await readFile(new URL('../src/'+file,import.meta.url),'utf8');
  const pattern=/\b(?:pool\.query|db\.query|query)\(\s*(`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/gs;
  for(const match of source.matchAll(pattern)){
   if(match[1].includes('${')){skipped.push(file+': dynamic SQL');continue;}
   const sql=runInNewContext(match[1],Object.create(null),{timeout:100});
   if(!/^\s*(select|insert|update|delete|with)\b/i.test(sql))continue;
   queries.push({file,sql});
  }
  // The bulk writer builds its INSERT strings from these literal column lists.
  const inserts=/insertRows\('([a-z_]+)',(\[[^\]]+\])/g;
  for(const match of source.matchAll(inserts)){
   const columns=runInNewContext(match[2],Object.create(null),{timeout:100});
   queries.push({file,sql:`insert into ${match[1]}(${columns.join(',')}) values(${columns.map((_,i)=>'$'+(i+1)).join(',')})`});
  }
 }
 await allowedSections({user:{sub:'00000000-0000-4000-8000-000000000000',activeRole:'hod'}},{query:async sql=>{queries.push({file:'services/academicAccess.js (expanded scope)',sql});return {rows:[]};}});
 const expandedScope=skipped.indexOf('services/academicAccess.js: dynamic SQL');
 if(expandedScope>=0)skipped.splice(expandedScope,1);
 let checked=0;const errors=[];
 // Bound concurrency to avoid overwhelming the application's connection pool.
 for(let i=0;i<queries.length;i+=4)await Promise.all(queries.slice(i,i+4).map(async({file,sql})=>{
  const count=Math.max(0,...[...sql.matchAll(/\$(\d+)/g)].map(match=>Number(match[1])));
  try{await pool.query('explain '+sql,Array(count).fill(null));checked++;}
  catch(error){errors.push({file,code:error.code,message:error.message,sql});}
 }));
 console.log(JSON.stringify({checked,skipped,errors},null,2));
 if(errors.length)process.exitCode=1;
}finally{await pool.end();}
