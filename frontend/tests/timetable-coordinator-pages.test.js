import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';

test('shared timetable conflict screen renders its initial state',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{
  const {ConflictDetection}=await server.ssrLoadModule('/src/ConflictDetection.jsx');
  const conflicts=renderToStaticMarkup(React.createElement(ConflictDetection));
  assert.match(conflicts,/Timetable conflict checks/);
  assert.match(conflicts,/Checking published timetables/);
 }finally{await server.close();}
});

test('teacher rules and rules-and-checks workspaces render for the coordinator',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{
  const {TimetableRulesWorkspace,legacyMatrix,understood}=await server.ssrLoadModule('/src/TimetableRulesWorkspace.jsx');
  const teachers=renderToStaticMarkup(React.createElement(TimetableRulesWorkspace,{initialPage:'teachers'}));
  assert.match(teachers,/Teacher rules/);
  assert.match(teachers,/When they can teach/);
  assert.match(teachers,/Add a rule to several teachers/);
  const rules=renderToStaticMarkup(React.createElement(TimetableRulesWorkspace,{initialPage:'rules'}));
  assert.match(rules,/Rules and checks/);
  assert.match(rules,/Always enforced/);
  assert.match(rules,/Special periods/);
  const migrated=legacyMatrix('no 8:40, Tuesday to Friday only');
  assert.equal(migrated.mode,'custom');
  assert.equal(migrated.matrix['1']['2'],false);
  assert.equal(migrated.matrix['2']['1'],false);
  assert.equal(migrated.matrix['2']['2'],true);
  assert.match(understood(migrated.mode,migrated.matrix),/Tue 9:30/);
 }finally{await server.close();}
});

test('failed run card groups unplaced classes and uses the simplified diagnosis layout',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{
  const {FailedRunCard}=await server.ssrLoadModule('/src/TimetableGeneratorWorkspace.jsx');
  const markup=renderToStaticMarkup(React.createElement(FailedRunCard,{run:{id:'run-43',runNumber:43,status:'failed',elapsedMs:18653,solverStages:[{stage:'single_pass_solve',elapsedMs:18653}],ruleModes:[{id:'rule-1',mode:'strict'}],violations:[{key:'cns-a',subjectCode:'24ct00'}],failureDiagnosis:{unplacedCount:86,diagnosisMs:2,ruleCauses:[{id:'rule-1',title:'No first hour',mode:'strict',affectedCount:38,sections:['III CSE A','III CSE B'],detail:'This rule blocks period one.'}],dataCauses:[{id:'teacher-overload',kind:'data',title:'Mrs. D. Sarvani is overloaded',detail:'Needs 24 periods, only 20 are free.',affectedCount:14,action:'hod_sheet'}],unplacedBySubject:[{subject:'CNS',code:'24ct00',count:8,sections:['III CSE A','III CSE B']}]}}}));
  assert.match(markup,/Could not finish: 86 classes have no place/);
  assert.match(markup,/Mrs\. D\. Sarvani is overloaded/);
  assert.match(markup,/No first hour/);
  assert.match(markup,/Strict/);
  assert.match(markup,/Preferred/);
  assert.match(markup,/Ignored/);
  assert.match(markup,/Run 43 · stopped/);
  assert.match(markup,/Show 86 unplaced classes/);
  assert.match(markup,/Best effort instead/);
  assert.match(markup,/Run again/);
  assert.doesNotMatch(markup,/And 74 more unplaced assignment/);
 }finally{await server.close();}
});
