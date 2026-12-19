import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL='postgresql://test:test@127.0.0.1:5432/test';
process.env.JWT_SECRET='test-only-secret-with-at-least-32-characters';
const {pool}=await import('../src/config/db.js');
const {buildTimetableSolverInput}=await import('../src/services/timetableInput.js');
test.after(()=>pool.end());

function fixture(term,selectedYears,{missingYear=null,oneSection=false}={}){
 const sections=selectedYears.flatMap(year=>(oneSection?['A']:['A','B']).map(name=>({id:`${year}${name}`,year_number:year,semester_number:(year-1)*2+(term==='even'?2:1),section_name:name,academic_year:'2026-2027'})));
 const sheetYears=[1,2,3,4].filter(year=>year!==missingYear).map(year=>({year,semesters:[{semester:(year-1)*2+(term==='even'?2:1),subjects:[{code:`SUB${year}`,name:`Subject ${year}`,confirmed:true,periodsPerWeek:1,type:'theory',assignments:{A:['teacher'],B:['teacher']}}]}]}));
 const calls=[];
 const db={query:async(sql,values=[])=>{
  calls.push({sql,values});
  if(sql.includes('from academic_sections'))return {rows:sections};
  if(sql.includes('from coordinator_assignment_sheets'))return {rows:[{id:'sheet',program:'B.Tech CSE',academic_year:'2026-2027',data:{years:sheetYears}}]};
  if(sql.includes('from room_pool_settings'))return {rows:[{allow_borrow:true,room_count_rule:'all_assigned_rooms'}]};
  return {rows:[]};
 }};
 return {sections,calls,db};
}

test('single and combined year generation remains scoped in both terms',async()=>{
 for(const term of ['odd','even'])for(let mask=1;mask<16;mask++){
  const years=[1,2,3,4].filter(year=>mask&(1<<(year-1))),{db,sections}=fixture(term,years);
  const result=await buildTimetableSolverInput({departmentId:'department',academicYear:'2026-2027',years,term,sectionIds:sections.map(row=>row.id)},db);
  assert.deepEqual(result.years.map(row=>row.year),years);
  assert.deepEqual(result.batches.map(row=>row.yearOfStudy),years);
  assert.equal(result.classes.length,years.length*2);
  assert.equal(result.tasks.length,years.length*2);
  assert.ok(result.tasks.every(task=>task.classIds.every(id=>sections.some(section=>section.id===id))));
  assert.equal(result.pendingHodEntries.length,0);
 }
});
test('extra requested years cannot block a single section with missing sheets outside its scope',async()=>{
 const {db,sections}=fixture('even',[3],{missingYear:1,oneSection:true});
 const result=await buildTimetableSolverInput({departmentId:'department',academicYear:'2026-2027',years:[1,2,3,4],term:'even',semester:2,sectionIds:sections.map(row=>row.id)},db);
 assert.deepEqual(result.years.map(row=>row.year),[3]);
 assert.deepEqual(result.batches.map(row=>row.yearOfStudy),[3]);
 assert.equal(result.classes.length,1);assert.equal(result.tasks.length,1);
 assert.equal(result.classes[0].semester,6);assert.deepEqual(result.pendingHodEntries,[]);
});
test('missing data for a selected year still blocks, and empty scopes are rejected',async()=>{
 const {db,sections}=fixture('odd',[2,3],{missingYear:2});
 const result=await buildTimetableSolverInput({departmentId:'department',academicYear:'2026-2027',years:[2,3],term:'odd',sectionIds:sections.map(row=>row.id)},db);
 assert.ok(result.pendingHodEntries.some(item=>item.blocking&&item.year===2));
 assert.ok(!result.pendingHodEntries.some(item=>item.year===1||item.year===4));
 await assert.rejects(buildTimetableSolverInput({academicYear:'2026-2027',years:[],sectionIds:[]},db),{status:400});
});
test('stability reads published events for selected classes across multiple years',async()=>{
 const {db,calls,sections}=fixture('even',[2,4],{oneSection:true});
 const ids=sections.map(row=>row.id);
 await buildTimetableSolverInput({departmentId:'department',academicYear:'2026-2027',years:[2,4],term:'even',sectionIds:ids,startFromPublished:true},db);
 const previous=calls.find(call=>call.sql.startsWith('select e.event_key'));
 assert.deepEqual(previous.values[2],ids);assert.match(previous.sql,/es.academic_section_id=any/);
});
