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
