// One checkout/round trip for the catalog; every subquery retains its scope.
const queries={
  "departments": "select * from departments where $1 or id=any($2::uuid[]) order by name",
  "subjects": "select * from subjects where $1 or department_id=any($2::uuid[]) order by code",
  "faculty": "select f.*,coalesce(f.full_name,u.full_name) full_name,coalesce(f.email,u.email) email,d.name department from faculty f left join users u on u.id=f.user_id left join departments d on d.id=f.department_id where f.active and (f.user_id is null or coalesce(u.active,true)) and ($1 or f.department_id=any($2::uuid[])) order by lower(coalesce(f.full_name,u.full_name))",
  "classrooms": "select * from classrooms order by room_code",
  "sections": "select x.*,d.name department,(select count(*)::int from students where academic_section_id=x.id and active) students from academic_sections x join departments d on d.id=x.department_id where $1 or x.department_id=any($2::uuid[]) order by d.name,x.year_number,x.section_name",
  "students": "select s.id,s.roll_number,s.academic_section_id,coalesce(nullif(s.full_name,''),u.full_name) full_name,s.section_label,s.active from students s left join users u on u.id=s.user_id where s.active and ($1 or s.department_id=any($2::uuid[])) order by s.roll_number,s.id limit $3 offset $4",
  "requests": "select r.*,u.full_name faculty from faculty_requests r join faculty f on f.id=r.faculty_id join users u on u.id=f.user_id where $1 or f.department_id=any($2::uuid[]) order by r.created_at desc",
  "sectionSubjects": "select ss.id,ss.academic_section_id section_id,ss.subject_id,ss.subject_type,ss.credits,ss.semester_number,su.code,su.name from section_subjects ss join academic_sections x on x.id=ss.academic_section_id join subjects su on su.id=ss.subject_id where $1 or x.department_id=any($2::uuid[]) order by su.code"
};

export async function managementCatalog(db,access,{includeStudents=false,page={limit:100,offset:0}}={}){
 const fields=Object.entries(queries).map(([key,sql])=>key==='students'&&!includeStudents?"'[]'::jsonb as students":
  '(select coalesce(jsonb_agg(record),'+"'[]'::jsonb"+') from ('+sql+') record) as "'+key+'"');
 const values=[access.institutionWide,access.departmentIds];
 if(includeStudents)values.push(page.limit+1,page.offset);
 return (await db.query('select '+fields.join(',\n'),values)).rows[0];
}
