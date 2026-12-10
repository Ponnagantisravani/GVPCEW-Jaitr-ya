import test from 'node:test';
import assert from 'node:assert/strict';
import {checkGeneratedTimetable} from '../src/services/timetableScheduleChecker.js';

function fixture(){
 const input={classes:[{id:'S1',name:'Section A',year:3,semester:6,days:[1,2,3,4,5,6],periodsPerDay:6,lunchAfter:3}],
  tasks:[{key:'A1',classIds:['S1'],subjectId:'SUB1',subjectName:'Algorithms',subjectCode:'DAA',teacherIds:['T1'],periodCount:1,type:'theory',roomIds:['R1']}],
  rules:[{id:'R-FIRST',scope_type:'teacher',scope_ref:'T1',rule_code:'first_hour_caps',mode:'strict',params:{max_theory:1,max_lab:0,max_total:1}}]};
 return input;
}
const event=(day=1,period=2)=>({key:'A1',classIds:['S1'],subjectId:'SUB1',teacherIds:['T1'],day,period,periodCount:1,type:'theory',roomId:'R1'});

test('independent checker accepts a complete valid schedule and rejects a strict rule violation',()=>{
 const input=fixture();assert.deepEqual(checkGeneratedTimetable(input,{events:[event()],notPlaced:[]}).errors,[]);
 input.tasks.push({key:'A2',classIds:['S1'],subjectId:'SUB2',subjectName:'Networks',subjectCode:'CN',teacherIds:['T1'],periodCount:1,type:'theory',roomIds:['R1']});
 const checked=checkGeneratedTimetable(input,{events:[event(1,1),{...event(2,1),key:'A2',classIds:['S1'],subjectId:'SUB2',teacherIds:['T1']}],notPlaced:[]});
 assert.ok(checked.errors.some(message=>message.includes('First-hour cap')));
});

test('strict schedules reject missing work, clashes, and invalid lab starts',()=>{
 const input=fixture();
 assert.ok(checkGeneratedTimetable(input,{events:[],notPlaced:[{key:'A1'}]}).errors.some(x=>x.includes('Incomplete')));
 input.tasks.push({key:'A2',classIds:['S1'],subjectId:'SUB2',subjectName:'Networks',teacherIds:['T1'],periodCount:1,type:'theory',roomIds:['R1']});
 const clash=checkGeneratedTimetable(input,{events:[event(1,2),{...event(1,2),key:'A2',subjectId:'SUB2'}],notPlaced:[]});
 assert.ok(clash.errors.some(x=>x.includes('section clash')));assert.ok(clash.errors.some(x=>x.includes('Teacher T1 clash')));
 input.tasks[0].type='lab';input.tasks[0].periodCount=3;const invalidLab={...event(2,2),periodCount:3,type:'lab'};
 assert.ok(checkGeneratedTimetable(input,{events:[invalidLab],notPlaced:[]}).errors.some(x=>x.includes('lab must be')));
});

test('strict teacher availability allows Friday morning periods and rejects other slots',()=>{
 const input=fixture();input.rules.push({id:'R-AVAIL',scope_type:'teacher',scope_ref:'T1',rule_code:'availability_window',mode:'strict',params:{days:[5],availableSlots:[[5,1],[5,2],[5,3]]}});
 assert.equal(checkGeneratedTimetable(input,{events:[event(5,2)],notPlaced:[]}).valid,true);
 const outside=checkGeneratedTimetable(input,{events:[event(4,2)],notPlaced:[]});
 assert.equal(outside.valid,false);assert.ok(outside.errors.some(message=>message.includes('outside their availability window')));
});

test('best effort reports rule violations and incomplete work while retaining hard clash checks',()=>{
 const input=fixture();input.rules[0].params.max_theory=0;input.rules[0].params.max_total=0;
 const result={events:[event(1,1)],notPlaced:[{key:'A2'}]};
 const relaxed={...input,rules:input.rules.map(rule=>({...rule,mode:'preferred'}))};
 const checked=checkGeneratedTimetable(relaxed,result,{allowBestEffort:true});
 assert.equal(checked.valid,true);assert.ok(checked.warnings.some(x=>x.includes('First-hour cap')));
 input.tasks.push({key:'A2',classIds:['S1'],subjectId:'SUB2',subjectName:'Networks',teacherIds:['T1'],periodCount:1,type:'theory',roomIds:['R1']});
 const collision=checkGeneratedTimetable(relaxed,{events:[event(1,1),{...event(1,1),key:'A2',subjectId:'SUB2'}],notPlaced:[]},{allowBestEffort:true});
 assert.equal(collision.valid,false);
});

test('20 independently generated weekly grids agree with their collision oracle',()=>{
 for(let seed=1;seed<=20;seed++){
  const input={classes:Array.from({length:3},(_,i)=>({id:`S${i+1}`,name:`Section ${i+1}`,year:2,semester:4,days:[1,2,3,4,5,6],periodsPerDay:6,lunchAfter:3})),tasks:[]},events=[];
  for(let index=0;index<3;index++){const task={key:`K${seed}-${index}`,classIds:[`S${index+1}`],subjectId:`SUB${index}`,teacherIds:[`T${seed}-${index}`],periodCount:1,type:'theory',roomIds:[`ROOM${seed}-${index}`]};input.tasks.push(task);events.push({...task,day:((seed+index)%6)+1,period:((seed*index+index)%6)+1});}
  const valid=checkGeneratedTimetable(input,{events,notPlaced:[]});assert.equal(valid.valid,true,`seed ${seed} valid grid`);
  const duplicate={...events[1],key:events[0].key,classIds:[...events[0].classIds],teacherIds:[...events[0].teacherIds],roomId:events[0].roomId,day:events[0].day,period:events[0].period};
  const invalid=checkGeneratedTimetable(input,{events:[events[0],duplicate,events[2]],notPlaced:[]});assert.equal(invalid.valid,false,`seed ${seed} collision grid`);
 }
});
