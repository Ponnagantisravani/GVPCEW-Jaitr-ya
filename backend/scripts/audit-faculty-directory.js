import {pool} from '../src/config/db.js';
import {readFile} from 'node:fs/promises';
import {normalizeFacultyName} from '../src/services/facultyDirectory.js';
try{
 const seed=JSON.parse(await readFile(new URL('../seed/faculty.json',import.meta.url),'utf8'));
 const [shortForms,names,allFaculty]=await Promise.all([
  pool.query(`select lower(trim(f.short_form)) short_form,array_agg(u.full_name order by u.full_name) names,count(*)::int count from faculty f left join users u on u.id=f.user_id where f.short_form is not null and trim(f.short_form)<>'' group by lower(trim(f.short_form)) having count(*)>1 order by lower(trim(f.short_form))`),
  pool.query(`select regexp_replace(regexp_replace(lower(coalesce(f.full_name,u.full_name)),'^(dr|mr|mrs|ms|miss|prof|professor)[.[:space:]]+',''),'[^[:alnum:]]+','','g') normalized_name,array_agg(coalesce(f.full_name,u.full_name) order by coalesce(f.full_name,u.full_name)) names,count(*)::int count from faculty f left join users u on u.id=f.user_id group by 1 having count(*)>1 order by 1`),
  pool.query(`select f.serial_no,coalesce(f.full_name,u.full_name) full_name,f.short_form,coalesce(d.name,'') department from faculty f left join users u on u.id=f.user_id left join departments d on d.id=f.department_id`)
 ]);
 const conflicts=seed.filter(item=>item.short_form).flatMap(item=>allFaculty.rows.filter(row=>row.short_form?.trim().toLowerCase()===item.short_form.toLowerCase()&&normalizeFacultyName(row.full_name)!==normalizeFacultyName(item.name)).map(row=>({short_form:item.short_form,requested_name:item.name,existing_name:row.full_name,existing_department:row.department})));
 const seeded=allFaculty.rows.filter(row=>row.department.toLowerCase()==='cse'&&row.serial_no>=1&&row.serial_no<=31);
 console.log(JSON.stringify({duplicateShortForms:shortForms.rows,duplicateNormalizedNames:names.rows,seedShortFormConflicts:conflicts,seededCseCount:seeded.length,missingShortFormSerials:seeded.filter(row=>row.short_form==null).map(row=>row.serial_no).sort((a,b)=>a-b)},null,2));
}catch(error){console.error('Faculty directory audit failed:',error.code||error.name||'database error');process.exitCode=1;}finally{await pool.end();}
