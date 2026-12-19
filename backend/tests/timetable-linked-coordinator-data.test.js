import test from 'node:test';
import assert from 'node:assert/strict';
import {readLinkedCoordinatorData} from '../src/services/timetableInput.js';

function linkedDb({subject,setting,livePeriods=3}){
 return {query:async sql=>{
  if(sql.includes('from semester_subjects ss'))return {rows:[{id:'subject-1',year:1,semester:1,subject_code:'CNS',subject_name:'Computer Networks',type:'lab',periods_per_week:livePeriods,elective_block_key:null,section_id:'section-1',section_name:'A',academic_year:'2026-2027',faculty_id:'faculty-1'}]};
  if(sql.includes('from coordinator_subject_settings where'))return {rows:setting?[{semester_subject_id:'subject-1',solver_type:subject.solverType,block_length:subject.blockLength,confirmed:subject.confirmed,last_hod_snapshot:setting}]:[]};
  if(sql.includes('from coordinator_section_teacher_overrides'))return {rows:[]};
  throw new Error(`Unexpected SQL: ${sql}`);
 }};
}

test('linked mode builds timetable rows from canonical HOD assignments plus coordinator overlays',async()=>{
 const snapshot={type:'lab',periodsPerWeek:3,code:'CNS',name:'Computer Networks'};
 const result=await readLinkedCoordinatorData(linkedDb({subject:{solverType:'continuous',blockLength:3,confirmed:true},setting:snapshot}),{id:'sheet-1',department_id:'department-1',assignment_mode:'linked',linked_structure_id:'structure-1',data:{years:[]}});
 const row=result.years[0].semesters[0].subjects[0];
 assert.equal(row.id,'subject-1');
 assert.equal(row.type,'continuous');
 assert.equal(row.blockLength,3);
 assert.equal(row.assignments.A[0],'faculty-1');
 assert.equal(row.confirmed,true);
});

test('a canonical HOD change invalidates a previously confirmed coordinator overlay',async()=>{
 const oldSnapshot={type:'lab',periodsPerWeek:3,code:'CNS',name:'Computer Networks'};
 const result=await readLinkedCoordinatorData(linkedDb({subject:{solverType:'lab',blockLength:3,confirmed:true},setting:oldSnapshot,livePeriods:4}),{id:'sheet-1',department_id:'department-1',assignment_mode:'linked',linked_structure_id:'structure-1',data:{years:[]}});
 assert.equal(result.years[0].semesters[0].subjects[0].confirmed,false);
});

test('manual mode returns the saved coordinator JSON without querying HOD tables',async()=>{
 const data={years:[{year:1,semesters:[]} ]};
 const result=await readLinkedCoordinatorData({query:async()=>{throw new Error('manual mode must not read linked rows');}},{assignment_mode:'manual',data});
 assert.equal(result,data);
});
