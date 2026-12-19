import test from 'node:test';
import assert from 'node:assert/strict';
import {existingSyllabus,programForDepartment,syllabusDepartment} from '../src/syllabus-form.js';
test('HOD defaults match the department',()=>{
 assert.equal(programForDepartment('CSE'),'B.Tech CSE');
 assert.equal(programForDepartment('Computer Science Engineering (AI & ML)'),'B.Tech CSM');
 assert.equal(programForDepartment('ECE'),'B.Tech ECE');
});

test('saved batch determines the initial department without conflating department records',()=>{
 const departments=[{id:'short',name:'CSE'},{id:'full',name:'Computer Science Engineering'}];
 const form={batch:'2024-2028',program:'',regulation:'Autonomous',departmentId:''};
 const row={department_id:'full',program:'B.Tech CSE',batch:'2024-2028',regulation:'Autonomous'};
 assert.equal(syllabusDepartment(departments,[row],form),'full');
 assert.equal(syllabusDepartment(departments,[row],{...form,departmentId:'short'}),'short');
 assert.equal(syllabusDepartment(departments,[row],{...form,program:'B.Tech CSM'}),'short');
 assert.equal(syllabusDepartment(departments,[row,{...row,department_id:'short'}],form),'short');
 assert.equal(syllabusDepartment([],[],form),'');
});
test('duplicate detection uses all four fields',()=>{
 const form={batch:'2024-2028',program:'B.Tech CSM',regulation:'Autonomous',departmentId:'csm'};
 const row={batch:form.batch,program:form.program,regulation:form.regulation,department_id:'csm'};
 assert.equal(existingSyllabus([row],form),row);
 for(const key of Object.keys(form))assert.equal(existingSyllabus([row],{...form,[key]:'different'}),undefined);
});
