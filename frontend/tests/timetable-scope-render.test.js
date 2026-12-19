import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';

test('scope picker clearly supports one year and a single section',async()=>{
 const server=await createServer({server:{middlewareMode:true},appType:'custom'});
 try{
  const {TimetableScopePicker}=await server.ssrLoadModule('/src/TimetableScopePicker.jsx');
  const sections=[1,2,3,4].flatMap(year=>['A','B'].map(name=>({id:`${year}${name}`,year_number:year,section_name:name,semester_number:year*2})));
  const html=renderToStaticMarkup(React.createElement(TimetableScopePicker,{sections,selectedIds:['3A'],onChange(){}}));
  assert.match(html,/Years to generate/);assert.match(html,/All years/);assert.match(html,/Clear selection/);
  assert.match(html,/Generating for Year III: 1 section\(s\)/);assert.match(html,/Year III \(1\/2 sections\)/);
  assert.match(html,/Year III · A/);assert.match(html,/Year III · B/);
  assert.doesNotMatch(html,/Year II · A|Year IV · B/);
  const empty=renderToStaticMarkup(React.createElement(TimetableScopePicker,{sections,selectedIds:[],onChange(){}}));
  assert.match(empty,/Select at least one year and section/);assert.doesNotMatch(empty,/Year III · A/);
 }finally{await server.close();}
});
