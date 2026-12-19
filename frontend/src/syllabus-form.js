export const syllabusPrograms=['B.Tech CSE','B.Tech CSM','B.Tech ECE','B.Tech EEE','B.Tech IT'];
export function programForDepartment(name=''){
 if(/AI|ML|CSM/i.test(name))return 'B.Tech CSM';
 if(/EEE|Electrical/i.test(name))return 'B.Tech EEE';
 if(/ECE|Electronics/i.test(name))return 'B.Tech ECE';
 if(/\bIT\b|Information/i.test(name))return 'B.Tech IT';
 return 'B.Tech CSE';
}
export function existingSyllabus(structures,form){
 return structures.find(row=>row.department_id===form.departmentId&&row.program===form.program
  &&row.regulation===form.regulation&&String(row.batch).replace(/\D+/g,'-')===form.batch.replace(/\D+/g,'-'));
}
export function syllabusDepartment(departments,structures,form){
 if(form.departmentId)return form.departmentId;
 // Prefer the department of the saved batch when a HOD manages separate
 // department records with similar names. Never override an explicit choice.
 const matches=structures.filter(row=>departments.some(department=>department.id===row.department_id)
  &&row.program===(form.program||programForDepartment(departments[0]?.name))
  &&row.regulation===form.regulation&&String(row.batch).replace(/\D+/g,'-')===form.batch.replace(/\D+/g,'-'));
 const ids=[...new Set(matches.map(row=>row.department_id))];
 return ids.length===1?ids[0]:departments[0]?.id||'';
}
