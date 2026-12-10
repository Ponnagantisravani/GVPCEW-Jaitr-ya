import dotenv from 'dotenv';
import XLSX from 'xlsx';
import {readFile} from 'node:fs/promises';
import {pool} from '../src/config/db.js';
import {parseInputRows} from '../src/routes/studentDirectory.js';

dotenv.config({path:new URL('../.env',import.meta.url)});
const workbookPath=process.argv[2];
if(!workbookPath)throw new Error('Pass the supplied .xlsx workbook path as the first argument.');

function departmentCode(name){const words=String(name||'').toUpperCase().match(/[A-Z0-9]+/g)||[];return words.filter(word=>!['AND','OF','THE'].includes(word)).map(word=>word[0]).join('');}
function academicYearNow(){const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'numeric'}).formatToParts(new Date()),year=Number(parts.find(x=>x.type==='year').value),month=Number(parts.find(x=>x.type==='month').value),start=month>=6?year:year-1;return `${start}-${start+1}`;}

const workbook=XLSX.readFile(workbookPath,{raw:true,cellText:false});
const allSheet=workbook.SheetNames.find(name=>name.trim().toLowerCase()==='all students');
if(!allSheet)throw new Error('Workbook does not contain the required All students sheet.');
const grid=XLSX.utils.sheet_to_json(workbook.Sheets[allSheet],{header:1,raw:false,defval:''});
const tidy=value=>String(value??'').replace(/^\uFEFF/,'').trim();
const headerIndex=grid.findIndex(row=>row.some(cell=>['roll_number','roll number','name','section','year'].includes(tidy(cell).toLowerCase())));
if(headerIndex<0)throw new Error('Could not find the student roster header row.');
const headers=grid[headerIndex].map(cell=>tidy(cell).toLowerCase().replace(/[\s-]+/g,'_'));
const indexes={roll_number:headers.findIndex(x=>['roll_number','rollno','roll_no'].includes(x)),name:headers.indexOf('name'),section:headers.indexOf('section'),year:headers.indexOf('year')};
if(Object.values(indexes).some(index=>index<0))throw new Error('Workbook must contain roll_number, name, section, and year columns.');
const inputRows=[];
for(let i=headerIndex+1;i<grid.length;i++){const row=grid[i];if(row.every(cell=>!tidy(cell)))continue;inputRows.push({roll_number:tidy(row[indexes.roll_number]),name:tidy(row[indexes.name]),section:tidy(row[indexes.section]),year:tidy(row[indexes.year]),sourceRow:i+1,sourceSheet:''});}
const parsed=parseInputRows(inputRows);
if(parsed.invalid.length||parsed.valid.length!==277)throw new Error(`Roster guard failed: expected 277 valid rows and no invalid rows; found ${parsed.valid.length} valid, ${parsed.invalid.length} invalid.`);
const expected={'3CSE1':68,'3CSE2':70,'3CSE3':70,'3CSE4':69},counts={};
for(const row of parsed.valid)counts[row.section]=(counts[row.section]||0)+1;
if(JSON.stringify(Object.fromEntries(Object.entries(counts).sort()))!==JSON.stringify(Object.fromEntries(Object.entries(expected).sort())))throw new Error(`Section count guard failed: ${JSON.stringify(counts)}`);

const migration=await readFile(new URL('../../database/student-directory.sql',import.meta.url),'utf8');
const db=await pool.connect();
try{
 await db.query('begin');
 await db.query(migration);
 const departments=(await db.query('select id,name from departments')).rows;
 const department=departments.find(row=>row.name.trim().toUpperCase()==='CSE'||departmentCode(row.name)==='CSE');
 if(!department)throw new Error('CSE department is missing from the configured database.');
 const latestYear=(await db.query('select academic_year from academic_sections where department_id=$1 order by academic_year desc limit 1',[department.id])).rows[0]?.academic_year;
 const academicYear=latestYear||academicYearNow();
 let added=0,updated=0;
 const sectionIds=new Map();
 for(const row of parsed.valid){
  const key=`${row.year}:${row.section_number}`;
  if(!sectionIds.has(key)){
   const active=(await db.query('select semester_number from timetable_active_semesters where department_id=$1 and year_number=$2 and academic_year=$3 order by program limit 1',[department.id,row.year,academicYear])).rows[0]?.semester_number||row.year*2-1;
   const names=[row.section_number,`CSE-${row.section_number}`,row.section];
   let section=(await db.query(`select id from academic_sections where department_id=$1 and year_number=$2 and semester_number=$3 and academic_year=$4 and section_name=any($5::text[]) order by case when section_name=$6 then 0 else 1 end limit 1`,[department.id,row.year,active,academicYear,names,row.section_number])).rows[0];
   if(!section)section=(await db.query(`insert into academic_sections(department_id,year_number,semester_number,section_name,academic_year) values($1,$2,$3,$4,$5) on conflict(department_id,year_number,semester_number,section_name,academic_year) do update set section_name=excluded.section_name returning id`,[department.id,row.year,active,row.section_number,academicYear])).rows[0];
   sectionIds.set(key,section.id);
  }
  const result=(await db.query(`insert into students(user_id,full_name,department_id,roll_number,section,section_label,academic_section_id,active) values(null,$1,$2,$3,$4,$5,$6,true) on conflict ((upper(btrim(roll_number)))) do update set full_name=excluded.full_name,department_id=excluded.department_id,section=excluded.section,section_label=excluded.section_label,academic_section_id=excluded.academic_section_id,active=true returning user_id,(xmax=0) inserted`,[row.name,department.id,row.roll_number,row.section_number,row.section,sectionIds.get(key)])).rows[0];
  if(result.inserted)added++;else updated++;
  if(result.user_id)await db.query('update users set full_name=$2 where id=$1',[result.user_id,row.name]);
 }
 const persisted=(await db.query(`select x.year_number as "year",s.section_label,count(*)::int count from students s join academic_sections x on x.id=s.academic_section_id where s.department_id=$1 and x.year_number=3 and s.active and s.section_label=any($2::text[]) group by x.year_number,s.section_label order by s.section_label`,[department.id,Object.keys(expected)])).rows;
 const persistedCounts=Object.fromEntries(persisted.map(row=>[row.section_label,row.count]));
 for(const [label,count] of Object.entries(expected))if(persistedCounts[label]!==count)throw new Error(`Post-import verification failed for ${label}: expected ${count}, found ${persistedCounts[label]||0}.`);
 await db.query('commit');
 console.log(JSON.stringify({database:process.env.DATABASE_URL?new URL(process.env.DATABASE_URL).hostname:'configured',department:department.name,academicYear,sourceRows:inputRows.length,valid:parsed.valid.length,added,updated,skipped:0,sectionCounts:persistedCounts},null,2));
}catch(error){await db.query('rollback');throw error;}finally{db.release();await pool.end();}
