import {randomUUID} from 'node:crypto';
import {pool} from '../config/db.js';
import {formatSyllabusFilename} from './syllabusPdfParser.js';
import {isConnectionError} from '../config/databaseConnection.js';

// A server timeout cancels work before pg's client-side read timeout expires.
// Destroy a client after a read timeout or failed rollback: its protocol state
// cannot safely be returned to the pool.
export async function syllabusTransaction(work){
 const db=await pool.connect().catch(error=>{
  if(isConnectionError(error))throw Object.assign(new Error('The database connection was interrupted. Refresh saved structures, then retry if the structure is missing.'),{status:503});
  throw error;
 });let stage='begin',discard;
 const query=async(sql,values)=>{stage=sql.split(/\s+/).slice(0,5).join(' ');return db.query(sql,values);};
 try{
  await query('begin');
  await query("set local statement_timeout='25s'");
  await query("set local lock_timeout='10s'");
  await query("set local idle_in_transaction_session_timeout='60s'");
  const result=await work(query);
  await query('commit');
  return result;
 }catch(error){
  const failedStage=stage;
  if(error.message==='Query read timeout'||isConnectionError(error)||error.code==='EPIPE')discard=error;
  try{await db.query('rollback');}catch(rollbackError){discard=rollbackError;}
  console.error('[hod-syllabus] transaction failed',{stage:failedStage,code:error.code,message:error.message});
  if(isConnectionError(error)||error.code==='EPIPE')throw Object.assign(new Error('The database connection was interrupted. Refresh saved structures, then retry if the structure is missing.'),{status:503});
  if(error.message==='Query read timeout'||['57014','55P03'].includes(error.code)){
   throw Object.assign(new Error('The database timed out while saving the structure. Refresh saved structures to check whether it completed, then retry if needed.'),{status:503});
  }
  throw error;
 }finally{db.release(discard);}
}

function insertRows(table,columns,rows){
 const values=[];
 const placeholders=rows.map(row=>'('+row.map(value=>{values.push(value);return '$'+values.length;}).join(',')+')');
 return [`insert into ${table}(${columns.join(',')}) values ${placeholders.join(',')} returning *`,values];
}

export async function saveSyllabusStructure({program,batch,regulation,departmentId,department,fileName,bytes,userId,matched}){
 for(const course of matched){
  if([course.credits,course.periodsPerWeek].some(value=>!Number.isFinite(value)||value<0||value>99)){
   throw Object.assign(new Error(`Invalid credits or periods per week for ${course.code}. Check this course in the syllabus PDF.`),{status:422});
  }
 }
 // Build every PDF and parameter array before checking out a database client.
 const id=randomUUID(),sourceId=randomUUID();
 const documents=[[sourceId,`${program} syllabus structure ${regulation}`,department,batch,'Original four-year source syllabus PDF',fileName,bytes,userId,departmentId,'draft']];
 const subjectRows=matched.map(course=>{
  const documentId=randomUUID();
  documents.push([documentId,course.title,department,batch,`Automatically split from ${fileName} (pages ${course.item.startPage}-${course.item.endPage})`,formatSyllabusFilename(course.code,course.title),course.pdf,userId,departmentId,'draft']);
  return [id,course.year,course.semester,course.code,course.title,course.type,course.credits,course.periodsPerWeek,1,documentId];
 });
 const documentInsert=insertRows('syllabi',['id','title','department','batch','description','file_name','pdf','created_by','department_id','status'],documents);
 // Do not return PDF bytea values over the connection a second time.
 documentInsert[0]=documentInsert[0].replace(' returning *','');
 const subjectInsert=insertRows('semester_subjects',['structure_id','year','semester','subject_code','subject_name','type','credits','periods_per_week','sections_count','syllabus_document_id'],subjectRows);
 return syllabusTransaction(async query=>{
  await query('select pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify([departmentId,batch,program,regulation])]);
  const existing=(await query('select id from syllabus_structures where department_id=$1 and batch=$2 and program=$3 and regulation=$4',[departmentId,batch,program,regulation])).rows[0];
  if(existing)throw Object.assign(new Error(`A structure for ${batch}, ${program} already exists. Delete it to upload a new one.`),{status:409});
  await query(`insert into syllabus_structures(id,department_id,program,regulation,batch,uploaded_by,status)
   values($1,$2,$3,$4,$5,$6,'draft')`,[id,departmentId,program,regulation,batch,userId]);
  await query(...documentInsert);
  const subjects=(await query(...subjectInsert)).rows.sort((a,b)=>a.semester-b.semester||a.subject_code.localeCompare(b.subject_code));
  const structure=(await query('update syllabus_structures set document_id=$2 where id=$1 returning *',[id,sourceId])).rows[0];
  return {structure,subjects};
 });
}
