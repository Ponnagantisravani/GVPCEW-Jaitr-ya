import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:5432/test';
const {failureDiagnosis}=await import('../src/routes/timetableRuns.js');

test('failed run diagnosis groups unplaced assignments by subject and uses real section names',()=>{
 const row={
  status:'failed',budget_seconds:20,department_name:'Computer Science and Engineering',
  scope:{roomCountRule:'n_minus_2'},
  input_snapshot:{
   classes:[{id:'a',name:'3 A',year:3,periodsPerDay:6,days:[1,2,3,4,5,6]},{id:'b',name:'3 B',year:3,periodsPerDay:6,days:[1,2,3,4,5,6]},{id:'c',name:'3 C',year:3,periodsPerDay:6,days:[1,2,3,4,5,6]},{id:'d',name:'3 D',year:3,periodsPerDay:6,days:[1,2,3,4,5,6]}],
   rooms:[{id:'r1',type:'classroom',active:true},{id:'r2',type:'classroom',active:true},{id:'r3',type:'classroom',active:true},{id:'r4',type:'classroom',active:true}],
   tasks:[{type:'theory',periodCount:10,classIds:['a','b','c','d']},{type:'theory',periodCount:10,classIds:['a','b','c','d']}],
   ruleSnapshot:[]
  },
  violations:[
   {key:'cns-a',subjectName:'CNS',subjectCode:'24ct00',classIds:['a'],sectionNames:['3 A'],reasonCode:'schedule_capacity',reason:'No available slot.'},
   {key:'cns-b',subjectName:'CNS',subjectCode:'24ct00',classIds:['b'],sectionNames:['3 B'],reasonCode:'schedule_capacity',reason:'No available slot.'}
  ]
 };
 const result=failureDiagnosis(row);
 assert.equal(result.unplacedCount,2);
 assert.equal(result.unplacedBySubject.length,1);
 assert.equal(result.unplacedBySubject[0].subject,'CNS');
 assert.equal(result.unplacedBySubject[0].code,'24ct00');
 assert.deepEqual(result.unplacedBySubject[0].sections,['III CSE A','III CSE B']);
 assert.equal(result.ruleCauses[0].id,'room-plan');
 assert.match(result.ruleCauses[0].detail,/Needs 80 room periods/);
 assert.equal(result.dataCauses.length,0);
});

test('lab capacity diagnosis uses the solver reason and never emits a generic unresolved label',()=>{
 const row={status:'failed',department_name:'CSE',scope:{},input_snapshot:{classes:[{id:'a',name:'3 A',year:3}],rooms:[],tasks:[],ruleSnapshot:[]},violations:[{key:'lab-a',subjectName:'CNS Lab',subjectCode:'24ct00',classIds:['a'],sectionNames:['3 A'],reasonCode:'no_free_lab',reason:'CNS Lab has no free 3-period slot in the teachers\' common working segments (DBMS Lab). Check the timetable grid settings, teacher availability, and lab assignments.',commonHalfDays:[{day:1,startPeriod:1}],teachers:[{name:'Mrs. Rao'}]}]};
 const result=failureDiagnosis(row);
 assert.equal(result.dataCauses[0].kind,'data');
 assert.match(result.dataCauses[0].detail,/no free 3-period slot/);
 assert.match(result.dataCauses[0].detail,/Mrs. Rao/);
 assert.doesNotMatch(result.dataCauses[0].detail,/does not identify/i);
});

test('lab start rule attribution names the saved rule and keeps its record id',()=>{
 const row={status:'failed',budget_seconds:20,department_name:'CSE',scope:{},input_snapshot:{classes:[],rooms:[],tasks:[],ruleSnapshot:[{id:'rule-1',title:'Allowed lab starts',rule_code:'lab_start_slots',mode:'strict'}]},violations:[{key:'lab-1',subjectName:'CNS Lab',subjectCode:'24ct00',reasonCode:'lab_start_rule',reason:'CNS Lab has no start allowed by Allowed lab starts. Change Allowed lab starts in Rules and checks.',sectionNames:['3 CSE A']}]};
 const result=failureDiagnosis(row);
 assert.equal(result.ruleCauses.length,1);
 assert.equal(result.ruleCauses[0].id,'rule-1');
 assert.equal(result.ruleCauses[0].title,'Allowed lab starts');
 assert.deepEqual(result.ruleCauses[0].sections,['III CSE A']);
 const otherDepartment=failureDiagnosis({...row,department_name:'Electronics and Communication Engineering',violations:[{...row.violations[0],sectionNames:['3 A']} ]});
 assert.deepEqual(otherDepartment.ruleCauses[0].sections,['III ECE A']);
});

test('solver failure response stays structured through run diagnosis mapping',()=>{
 const result=failureDiagnosis({
  status:'failed',budget_seconds:20,department_name:'CSE',scope:{},
  input_snapshot:{classes:[{id:'a',name:'3 A',year:3}],rooms:[],tasks:[],ruleSnapshot:[],solverFailure:{
   unplacedCount:2,
   conflictingRules:[{id:'rule-uuid',label:'No first hour',mode:'strict',message:'Preferred frees 2 classes.',placesIfPreferred:2,placesIfIgnored:2,blocksClasses:['III CSE A']}],
   dataProblems:[{id:'lab:no-room',label:'CNS lab has no room',message:'CNS (24ct00) has no assigned lab room.',fixAction:'rooms_labs'}],
   notPlacedGrouped:[{causeId:'no_free_lab',label:'CNS lab room missing',count:2,classes:[]}],
   bestEffortAvailable:true,diagnosis:{testedStrictRules:7,diagnosisTimeMs:1200}
  }},violations:[]
 });
 assert.equal(result.unplacedCount,2);
 assert.equal(result.ruleCauses[0].id,'rule-uuid');
 assert.equal(result.ruleCauses[0].placesIfPreferred,2);
 assert.equal(result.dataCauses[0].action,'rooms_labs');
 assert.deepEqual(result.notPlacedGrouped[0].causeId,'no_free_lab');
 assert.equal(result.diagnosisMs,1200);
});
