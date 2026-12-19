import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
test('syllabus page has four dropdowns, no version, and blocks an existing structure',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{
  const {Syllabus}=await server.ssrLoadModule('/src/HodWorkspace.jsx');
  const data={departments:[{id:'short',name:'CSE'},{id:'cse',name:'Computer Science Engineering'}],structures:[{id:'saved',department_id:'cse',program:'B.Tech CSE',regulation:'Autonomous',batch:'2024-2028',subject_count:72,semester_count:8,status:'draft'}]};
  const html=renderToStaticMarkup(React.createElement(Syllabus,{state:{data,act(){},setError(){},setNotice(){}}}));
  assert.equal((html.match(/<select/g)||[]).length,4);
  assert.doesNotMatch(html,/Version|vundefined/);
  assert.match(html,/already exists. Delete it below/);
  assert.match(html,/<button class="hod-primary-button" disabled=""/);
  assert.match(html,/<option value="cse" selected="">Computer Science Engineering/);
  assert.match(html,/hod-structure-department">Computer Science Engineering/);
  assert.match(html,/hod-structure-open/);assert.match(html,/hod-structure-delete/);
  assert.match(html,/<dialog/);assert.match(html,/Cancel/);assert.match(html,/8 semesters, 72 subjects/);
 }finally{await server.close();}
});
