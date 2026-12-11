import test from 'node:test';
import assert from 'node:assert/strict';
import {solveTimetableLocally} from '../src/services/timetableLocalSolver.js';
import {checkGeneratedTimetable} from '../src/services/timetableScheduleChecker.js';

function basePayload(){
 return {
  classes:[{id:'A',name:'Section A',year:3,semester:5,days:[1,2,3,4,5,6],periodsPerDay:6,lunchAfter:3,studentCount:60},{id:'B',name:'Section B',year:3,semester:5,days:[1,2,3,4,5,6],periodsPerDay:6,lunchAfter:3,studentCount:60}],
  teachers:[...['T1','T2','M','X','Y'].map(id=>({id,name:id,preset:'any',days:[1,2,3,4,5,6],maxPerDay:6,maxPerWeek:24,firstPeriodLimit:6}))],
  rooms:[{id:'R1',name:'Room 1',type:'classroom',capacity:60,active:true},{id:'LAB',name:'Lab 1',type:'lab',capacity:60,active:true}],
  tasks:[
   {key:'A-OS-1',subjectName:'OS',subjectCode:'OS',subjectId:'OS',classIds:['A'],teacherIds:['T1'],periodCount:1,type:'theory',roomIds:['R1']},
   {key:'A-OS-2',subjectName:'OS',subjectCode:'OS',subjectId:'OS',classIds:['A'],teacherIds:['T1'],periodCount:1,type:'theory',roomIds:['R1']},
   {key:'B-CD-1',subjectName:'CD',subjectCode:'CD',subjectId:'CD',classIds:['B'],teacherIds:['T1'],periodCount:1,type:'theory',roomIds:['R1']},
   {key:'A-DBMS',subjectName:'DBMS',subjectCode:'DBMS',subjectId:'DBMS',classIds:['A'],teacherIds:['M','X','Y'],periodCount:3,type:'lab',roomIds:['LAB'],batchSize:60},
   {key:'B-CN',subjectName:'CN',subjectCode:'CN',subjectId:'CN',classIds:['B'],teacherIds:['M','X','Y'],periodCount:3,type:'lab',roomIds:['LAB'],batchSize:60}
  ]
 };
}

test('local CSP schedules every exact input task, keeps three-person labs continuous, and avoids shared teacher conflicts',()=>{
 const input=basePayload(),result=solveTimetableLocally(input,{maxMs:5000});
 assert.equal(result.status,'feasible');assert.equal(result.events.length,input.tasks.length);assert.deepEqual(result.notPlaced,[]);
 for(const lab of result.events.filter(event=>event.type==='lab')){assert.equal(lab.periodCount,3);assert.equal(lab.teacherIds.length,3);}
 assert.equal(checkGeneratedTimetable(input,result).valid,true);
 const sharedTeacherSlots=[];for(const event of result.events)if(event.teacherIds.includes('T1'))sharedTeacherSlots.push(`${event.day}/${event.period}`);assert.equal(new Set(sharedTeacherSlots).size,sharedTeacherSlots.length);
});

test('local CSP rejects an unavailable lab teammate and returns no partial timetable',()=>{
 const input=basePayload();input.tasks=input.tasks.filter(task=>task.key==='A-DBMS');input.teachers.find(t=>t.id==='X').preset='custom';input.teachers.find(t=>t.id==='X').days=[1];input.teachers.find(t=>t.id==='X').availableSlots=[[1,2],[1,3],[1,4]];
 const result=solveTimetableLocally(input,{maxMs:2000});assert.equal(result.status,'infeasible');assert.deepEqual(result.events,[]);assert.equal(result.notPlaced.length,1);assert.match(result.notPlaced[0].reason,/availability/);
});

test('local CSP adapts to a different subject list and exact weekly counts',()=>{
 const input={
  classes:[{id:'C',name:'Section C',year:2,semester:4,days:[1,2,3,4,5,6],periodsPerDay:6,lunchAfter:3,studentCount:30}],
  teachers:['Q','R','S','U'].map(id=>({id,name:`Teacher ${id}`,preset:'any',days:[1,2,3,4,5,6],maxPerDay:6,maxPerWeek:24,firstPeriodLimit:6})),
  rooms:[{id:'CLASS-C',name:'Room C',type:'classroom',capacity:40,active:true},{id:'LAB-C',name:'Lab C',type:'lab',capacity:40,active:true}],
  tasks:[
   {key:'C-ARCH-1',subjectName:'Architecture',subjectCode:'ARCH',subjectId:'ARCH',classIds:['C'],teacherIds:['Q'],periodCount:1,type:'theory',roomIds:['CLASS-C']},
   {key:'C-SEC-1',subjectName:'Security',subjectCode:'SEC',subjectId:'SEC',classIds:['C'],teacherIds:['R'],periodCount:1,type:'theory',roomIds:['CLASS-C']},
   {key:'C-SEC-2',subjectName:'Security',subjectCode:'SEC',subjectId:'SEC',classIds:['C'],teacherIds:['R'],periodCount:1,type:'theory',roomIds:['CLASS-C']},
   {key:'C-CLOUD-LAB',subjectName:'Cloud Lab',subjectCode:'CLOUD',subjectId:'CLOUD',classIds:['C'],teacherIds:['Q','S','U'],periodCount:3,type:'lab',roomIds:['LAB-C'],batchSize:30}
  ]
 };
 const result=solveTimetableLocally(input,{maxMs:5000});
 assert.equal(result.status,'feasible');assert.equal(checkGeneratedTimetable(input,result).valid,true);
 const counts=new Map();for(const event of result.events)counts.set(event.subjectName,(counts.get(event.subjectName)||0)+event.periodCount);
 assert.deepEqual(Object.fromEntries(counts),{'Architecture':1,'Security':2,'Cloud Lab':3});
});

test('independent validation rejects an extra theory assignment and a lab missing an assistant',()=>{
 const input=basePayload(),valid=solveTimetableLocally(input,{maxMs:5000});assert.equal(valid.status,'feasible');
 const extra={...valid,events:[...valid.events,{...valid.events[0],key:'invented'}]};assert.equal(checkGeneratedTimetable(input,extra).valid,false);
 const missingAssistant={...valid,events:valid.events.map(event=>event.key==='A-DBMS'?{...event,teacherIds:event.teacherIds.slice(0,2)}:event)};assert.equal(checkGeneratedTimetable(input,missingAssistant).valid,false);
});

