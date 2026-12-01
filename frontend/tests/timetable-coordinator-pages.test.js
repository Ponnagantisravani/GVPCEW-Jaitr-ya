import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';

test('coordinator wizard and conflict screen render their initial states',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{
  const [{TimetableWizard},{ConflictDetection}]=await Promise.all([server.ssrLoadModule('/src/TimetableWizard.jsx'),server.ssrLoadModule('/src/ConflictDetection.jsx')]);
  const wizard=renderToStaticMarkup(React.createElement(TimetableWizard));
  const conflicts=renderToStaticMarkup(React.createElement(ConflictDetection));
  assert.match(wizard,/GENERATE TIMETABLE/);
  assert.match(wizard,/Send confirmed HOD assignments/);
  assert.match(conflicts,/Timetable conflict checks/);
  assert.match(conflicts,/Checking published timetables/);
 }finally{await server.close();}
});
