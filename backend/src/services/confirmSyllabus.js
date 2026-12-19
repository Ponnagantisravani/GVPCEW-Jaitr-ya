// All calls use the route's existing transaction and department authorization.
export async function confirmSyllabus(db,structure,subjects,userId){
 const unique=[...new Map(subjects.map(s=>[s.subject_code.toLowerCase(),s])).values()];
 const existing=(await db.query('select id,code,department_id from subjects where lower(code)=any($1::text[])',[unique.map(s=>s.subject_code.toLowerCase())])).rows;
 if(existing.some(s=>s.department_id!==structure.department_id))throw Object.assign(new Error('A course code belongs to another department. Review the structure before confirming.'),{status:409});
 const byCode=new Map(existing.map(s=>[s.code.toLowerCase(),s.id]));
 const missing=unique.filter(s=>!byCode.has(s.subject_code.toLowerCase()));
 if(missing.length){
  const saved=await db.query(`insert into subjects(code,name,department_id,year_number,semester_number)
   select r.code,r.name,$1,r.year,r.semester from jsonb_to_recordset($2::jsonb) r(code text,name text,year int,semester int)
   returning id,code`,[structure.department_id,JSON.stringify(missing.map(s=>({code:s.subject_code,name:s.subject_name,year:s.year,semester:s.semester})))]);
  for(const s of saved.rows)byCode.set(s.code.toLowerCase(),s.id);
 }
 await db.query(`update subjects su set name=r.name,year_number=r.year,semester_number=r.semester
  from jsonb_to_recordset($1::jsonb) r(id uuid,name text,year int,semester int) where su.id=r.id and su.department_id=$2`,
 [JSON.stringify(unique.map(s=>({id:byCode.get(s.subject_code.toLowerCase()),name:s.subject_name,year:s.year,semester:s.semester}))),structure.department_id]);
 await db.query(`update semester_subjects ss set subject_id=r.subject_id
  from jsonb_to_recordset($1::jsonb) r(id uuid,subject_id uuid) where ss.id=r.id and ss.structure_id=$2`,
 [JSON.stringify(subjects.map(s=>({id:s.id,subject_id:byCode.get(s.subject_code.toLowerCase())}))),structure.id]);
 await db.query(`insert into section_subjects(academic_section_id,subject_id,subject_type,credits,semester_number,created_by)
  select x.id,ss.subject_id,ss.type,ss.credits,ss.semester,$3 from semester_subjects ss
  join academic_sections x on x.department_id=$2 and x.year_number=ss.year and x.semester_number=ss.semester
  where ss.structure_id=$1 on conflict do nothing`,[structure.id,structure.department_id,userId]);
 await db.query(`update syllabi sy set subject_id=r.subject_id,status='published',published_at=now()
  from (select distinct on(syllabus_document_id) syllabus_document_id,subject_id from semester_subjects
   where structure_id=$1 and syllabus_document_id is not null order by syllabus_document_id,year desc,semester desc) r
  where sy.id=r.syllabus_document_id`,[structure.id]);
 await db.query("update syllabus_structures set status='confirmed',confirmed_at=now() where id=$1",[structure.id]);
}
