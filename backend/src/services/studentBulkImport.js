// Called only after the directory route has validated rows and department access.
export async function importStudentRows(db,rows,department,academicYear){
 if(!rows.length)return {added:0,updated:0};
 const [active,existing]=await Promise.all([
  db.query('select distinct on(year_number) year_number,semester_number from timetable_active_semesters where department_id=$1 and academic_year=$2 order by year_number,program',[department.id,academicYear]),
  db.query('select id,year_number,semester_number,section_name from academic_sections where department_id=$1 and academic_year=$2',[department.id,academicYear])
 ]);
 const terms=new Map(active.rows.map(row=>[Number(row.year_number),Number(row.semester_number)]));
 const sections=new Map(),missing=[];
 for(const row of rows){
  const key=`${row.year}:${row.section_number}`;if(sections.has(key))continue;
  const semester=terms.get(row.year)||row.year*2-1;
  const names=[row.section_number,`CSE-${row.section_number}`,`${row.year}CSE${row.section_number}`];
  const found=existing.rows.filter(s=>Number(s.year_number)===row.year&&Number(s.semester_number)===semester&&names.includes(s.section_name)).sort((a,b)=>Number(b.section_name===row.section_number)-Number(a.section_name===row.section_number))[0];
  sections.set(key,found||null);
  if(!found)missing.push({year:row.year,semester,number:row.section_number});
 }
 if(missing.length){
  const created=await db.query(`insert into academic_sections(department_id,year_number,semester_number,section_name,academic_year)
   select $1,r.year,r.semester,r.number,$2 from jsonb_to_recordset($3::jsonb) r(year int,semester int,number text)
   on conflict(department_id,year_number,semester_number,section_name,academic_year) do update set section_name=excluded.section_name
   returning id,year_number,section_name`,[department.id,academicYear,JSON.stringify(missing)]);
  for(const row of created.rows)sections.set(`${row.year_number}:${row.section_name}`,row);
 }
 const input=rows.map(row=>({name:row.name,roll:row.roll_number,number:row.section_number,label:row.section,section_id:sections.get(`${row.year}:${row.section_number}`).id}));
 const saved=await db.query(`with saved as (
  insert into students(user_id,full_name,department_id,roll_number,section,section_label,academic_section_id,active)
  select null,r.name,$1,r.roll,r.number,r.label,r.section_id,true
  from jsonb_to_recordset($2::jsonb) r(name text,roll text,number text,label text,section_id uuid)
  on conflict ((upper(btrim(roll_number)))) do update set full_name=excluded.full_name,
   department_id=excluded.department_id,section=excluded.section,section_label=excluded.section_label,
   academic_section_id=excluded.academic_section_id,active=true
  returning user_id,full_name,(xmax=0) inserted
 ),synced as (
  update users u set full_name=s.full_name from saved s where u.id=s.user_id returning u.id
 ) select count(*) filter(where inserted)::int added,count(*) filter(where not inserted)::int updated from saved`,[department.id,JSON.stringify(input)]);
 return saved.rows[0];
}
