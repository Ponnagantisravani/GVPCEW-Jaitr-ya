import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';

const faculty=[{id:'teacher-1',full_name:'Faculty One'},{id:'teacher-2',full_name:'Faculty Two'}];
const sections=[{name:'A'},{name:'B'},{name:'C'},{name:'D'}];
const renderBlock=async(subject,extra={})=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{
  const {ElectiveBlockEditor}=await server.ssrLoadModule('/src/CoordinatorAssignmentSheet.jsx');
  return renderToStaticMarkup(React.createElement(ElectiveBlockEditor,{subject,sections,faculty,disabled:false,departmentId:'department-1',departmentName:'Sample Department',onAdded(){},onChange(){},onSubjectChange(){},...extra}));
 }finally{await server.close();}
};

test('elective block uses one shared teacher and per-subject confirmation rows',async()=>{
 const html=await renderBlock({id:'pe-2',name:'PE-2',code:'PE-2',periodsPerWeek:4,type:'elective',electiveBlock:{courses:[
  {id:'course-1',name:'Cloud Systems',code:'CS401',teacherId:'teacher-1',confirmed:true},
  {id:'course-2',name:'Data Science',code:'CS402',teacherId:'teacher-2',confirmed:false},
 ],sameTimeForAllSections:true,notAt840:true}});
 assert.match(html,/All sections A, B, C, D together/);
 assert.match(html,/2 periods per week|4 periods per week/);
 assert.match(html,/Subject/);assert.match(html,/Teacher/);assert.match(html,/Confirm/);
 assert.doesNotMatch(html,/A teacher|B teacher|C teacher|D teacher|Mark not offered|Theory/);
 assert.match(html,/Cloud Systems/);assert.match(html,/Data Science/);
 assert.match(html,/1 of 2 subjects confirmed/);
 assert.match(html,/2 teachers/);
 assert.match(html,/Needs 2 rooms at that time/);
 assert.doesNotMatch(html,/Save sheet/);
});

test('a block offers only an optional third subject and reports duplicate teachers',async()=>{
 const base={id:'pe-2',name:'PE-2',code:'PE-2',periodsPerWeek:4,type:'elective',electiveBlock:{courses:[
  {id:'one',name:'Course One',code:'C1',teacherId:'teacher-1',confirmed:true},
  {id:'two',name:'Course Two',code:'C2',teacherId:'teacher-1',confirmed:true},
 ],sameTimeForAllSections:true,notAt840:true}};
 const two=await renderBlock(base);
 assert.match(two,/\+ Add one more subject \(only if needed\)/);
 assert.match(two,/same teacher picked twice/);
 assert.match(two,/A teacher cannot teach two subjects in this block/);
 assert.doesNotMatch(two,/>Remove</);
 const three=await renderBlock({...base,electiveBlock:{...base.electiveBlock,courses:[...base.electiveBlock.courses,{id:'three',name:'Course Three',code:'C3',teacherId:'teacher-2',confirmed:false}]}});
 assert.doesNotMatch(three,/\+ Add one more subject/);
 assert.match(three,/>Remove</);
});

test('collapsed block is ready only when all courses have a teacher and are confirmed',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{
  const {ElectiveBlockEditor}=await server.ssrLoadModule('/src/CoordinatorAssignmentSheet.jsx');
  const html=renderToStaticMarkup(React.createElement(ElectiveBlockEditor,{subject:{id:'pe-2',name:'PE-2',periodsPerWeek:4,type:'elective',electiveBlock:{courses:[
   {id:'one',name:'Course One',code:'C1',teacherId:'teacher-1',confirmed:true},
   {id:'two',name:'Course Two',code:'C2',teacherId:'teacher-2',confirmed:true},
  ]}},sections,faculty,disabled:false,departmentId:'department-1',departmentName:'Sample Department',onAdded(){},onChange(){},onSubjectChange(){}}));
  assert.match(html,/class="ready"/);
  assert.match(html,/2 of 2 subjects confirmed/);
 }finally{await server.close();}
});

test('HOD snapshots populate sections, subjects and confirmed section teachers',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{
  const {assignmentDataFromHodSnapshot}=await server.ssrLoadModule('/src/CoordinatorAssignmentSheet.jsx');
  const imported=assignmentDataFromHodSnapshot({years:[{year:3,semesters:[{semester:6,subjects:[{id:'hod-subject',code:'CS601',name:'Distributed Systems',type:'theory',periodsPerWeek:4,sections:[
   {sectionName:'A',academicYear:'2024-2028',facultyId:'teacher-1',confirmed:true},
   {sectionName:'B',academicYear:'2024-2028',facultyId:'teacher-2',confirmed:true},
  ]}]}]}]});
  const year=imported.years.find(row=>row.year===3),term=year.semesters.find(row=>row.semester===6),subject=term.subjects[0];
  assert.deepEqual(year.sections.map(row=>row.name),['A','B']);
  assert.deepEqual(subject.assignments,{A:['teacher-1'],B:['teacher-2']});
  assert.equal(subject.confirmed,true);
 }finally{await server.close();}
});

test('HOD synchronization fills missing subjects while preserving coordinator edits',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{
  const {assignmentDataFromHodSnapshot,mergeHodDataIntoCoordinator}=await server.ssrLoadModule('/src/CoordinatorAssignmentSheet.jsx');
  const incoming=assignmentDataFromHodSnapshot({years:[{year:3,semesters:[{semester:6,subjects:[
   {code:'CS601',name:'HOD name',type:'theory',periodsPerWeek:4,sections:[{sectionName:'A',facultyId:'hod-teacher',confirmed:true},{sectionName:'B',facultyId:'teacher-2',confirmed:true}]},
   {code:'CS602',name:'Missing subject',type:'lab',periodsPerWeek:3,sections:[{sectionName:'A',facultyId:'teacher-1',confirmed:true}]},
  ]}]}]});
  const current={years:[{year:3,sections:[{name:'A',academicYear:'2024-2028'}],semesters:[{semester:6,subjects:[{code:'CS601',name:'Coordinator name',type:'theory',periodsPerWeek:4,confirmed:false,assignments:{A:['coordinator-teacher']}}]}]}]};
  const merged=mergeHodDataIntoCoordinator(current,incoming),subjects=merged.years[0].semesters[0].subjects;
  assert.equal(subjects.length,2);
  assert.equal(subjects[0].name,'Coordinator name');
  assert.deepEqual(subjects[0].assignments,{A:['coordinator-teacher'],B:['teacher-2']});
  assert.equal(subjects[0].confirmed,true);
  assert.equal(subjects[1].code,'CS602');
 }finally{await server.close();}
});
