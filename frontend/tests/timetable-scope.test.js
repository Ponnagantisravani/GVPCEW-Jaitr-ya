import test from 'node:test';
import assert from 'node:assert/strict';
import {timetableScope,toggleTimetableYear} from '../src/timetable-scope.js';
const sections=[1,2,3,4].flatMap(year=>['A','B'].map(name=>({id:`${year}${name}`,year_number:year,section_name:name,semester_number:year*2})));

test('every nonempty combination of years produces exactly its selected sections',()=>{
 for(let mask=1;mask<16;mask++){
  let selected=[];const years=[1,2,3,4].filter(year=>mask&(1<<(year-1)));
  for(const year of years)selected=toggleTimetableYear(sections,selected,year);
  const scope=timetableScope(sections,selected);
  assert.deepEqual(scope.years,years);assert.equal(scope.sectionIds.length,years.length*2);
  assert.ok(scope.sectionIds.every(id=>years.includes(Number(id[0]))));
 }
});
test('partial sections, removed years, clear and stale IDs cannot widen generation scope',()=>{
 assert.deepEqual(timetableScope(sections,['3A','stale']),{years:[3],sectionIds:['3A']});
 assert.deepEqual(toggleTimetableYear(sections,['3A','3B'],3),[]);
 assert.deepEqual(toggleTimetableYear(sections,['3A'],3),['3A','3B']);
 assert.deepEqual(timetableScope(sections,[]),{years:[],sectionIds:[]});
});
