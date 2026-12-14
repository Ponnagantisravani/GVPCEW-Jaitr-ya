import test from 'node:test';
import assert from 'node:assert/strict';
import {copyRuleWithAudit,createRuleWithAudit,deleteRuleWithAudit,updateRuleWithAudit,validateRuleParams} from '../src/services/timetableRuleRegistry.js';

test('a teacher finish-by rule persists and can be read back',async()=>{
 const saved=[];
 const db={query:async(sql,args=[])=>{
  if(sql.includes('insert into timetable_rules')){
   const row={id:'rule-vinay-finish-by',department_id:args[0],program:args[1],academic_year:args[2],year_of_study:args[3],semester:args[4],scope_type:args[5],scope_ref:args[6],rule_code:args[7],params:JSON.parse(args[8]),mode:args[9],weight:args[10],source:args[11],requested_by:args[12],status:args[13],note:args[14],inherited_from_rule_id:args[15]};
   saved.push(row);return {rows:[row]};
  }
  if(sql.includes('insert into rule_change_log'))return {rows:[]};
  if(sql.includes('select * from timetable_rules where id=$1'))return {rows:saved.filter(row=>row.id===args[0])};
  throw new Error(`Unexpected query in test: ${sql}`);
 }};
 const created=await createRuleWithAudit(db,{department_id:'dept-1',program:'B.Tech CSE',academic_year:'2026-2027',year_of_study:3,semester:6,scope_type:'teacher',scope_ref:'vinay-kumar',rule_code:'finish_by',params:{last_period:5,extended_days:1},mode:'strict',weight:0,source:'coordinator'},'coordinator-1');
 const readBack=(await db.query('select * from timetable_rules where id=$1',[created.id])).rows[0];
 assert.equal(readBack.scope_ref,'vinay-kumar');
 assert.deepEqual(readBack.params,{last_period:5,extended_days:1});
 assert.equal(readBack.mode,'strict');
});

test('rule parameters are checked against the registered definition schema',()=>{
 const schema={type:'object',properties:{last_period:{type:'integer',minimum:1,maximum:12},extended_days:{type:'integer',minimum:0,maximum:6}},required:['last_period','extended_days']};
 assert.deepEqual(validateRuleParams(schema,{last_period:5,extended_days:1}),[]);
 assert.ok(validateRuleParams(schema,{last_period:13,extended_days:-1}).length>=2);
 assert.ok(validateRuleParams(schema,{last_period:'five'}).length>=1);
});

test('rule updates and deletions keep before-and-after audit entries',async()=>{
 let current={id:'rule-1',rule_code:'finish_by',params:{last_period:5,extended_days:1},mode:'strict',weight:0,note:'',source:'coordinator',status:'active'};
 const changes=[];
 const db={query:async(sql,args=[])=>{
  if(sql.includes('select * from timetable_rules'))return {rows:current?[current]:[]};
  if(sql.includes('update timetable_rules')){current={...current,params:JSON.parse(args[1]),mode:args[2],weight:args[3],note:args[4]};return {rows:[current]};}
  if(sql.includes('insert into rule_change_log')){if(sql.includes("'update'"))changes.push({action:'update',oldValue:JSON.parse(args[2]),newValue:JSON.parse(args[3])});else changes.push({action:'delete',oldValue:JSON.parse(args[2]),newValue:null});return {rows:[]};}
  if(sql.includes('delete from timetable_rules')){current=null;return {rows:[]};}
  throw new Error(`Unexpected query in test: ${sql}`);
 }};
 await updateRuleWithAudit(db,'rule-1',{mode:'preferred',weight:8},'coordinator-1','accepted suggestion 1');
 await deleteRuleWithAudit(db,'rule-1','coordinator-1','removed duplicate');
 assert.deepEqual(changes.map(row=>row.action),['update','delete']);
 assert.equal(changes[0].oldValue.mode,'strict');assert.equal(changes[0].newValue.mode,'preferred');
 assert.equal(changes[1].oldValue.weight,8);assert.equal(changes[1].newValue,null);
 assert.equal(current,null);
});

test('copying a rule records its source and a copy audit entry',async()=>{
 const audits=[];
 const db={query:async(sql,args=[])=>{
  if(sql.includes('insert into timetable_rules')){
   const row={id:'copied-rule',department_id:args[0],program:args[1],academic_year:args[2],year_of_study:args[3],semester:args[4],scope_type:args[5],scope_ref:args[6],rule_code:args[7],params:JSON.parse(args[8]),mode:args[9],weight:args[10],source:args[11],requested_by:args[12],status:args[13],note:args[14],inherited_from_rule_id:args[15]};
   return {rows:[row]};
  }
  if(sql.includes('insert into rule_change_log')){audits.push({action:args[2],newValue:JSON.parse(args[3])});return {rows:[]};}
  throw new Error(`Unexpected query in test: ${sql}`);
 }};
 const copied=await copyRuleWithAudit(db,{id:'source-rule',department_id:'dept-1',program:'B.Tech',academic_year:'2025-2026',year_of_study:3,semester:6,scope_type:'semester',scope_ref:null,rule_code:'no_back_to_back',params:{days_allowed:1},mode:'preferred',weight:9,note:'',source:'coordinator',status:'active'},{department_id:'dept-1',program:'B.Tech',academic_year:'2026-2027',year_of_study:2,semester:4},'coordinator-1','copied from III CSE');
 assert.equal(copied.inherited_from_rule_id,'source-rule');
 assert.equal(copied.academic_year,'2026-2027');
 assert.equal(audits[0].action,'copy');
 assert.equal(audits[0].newValue.inherited_from_rule_id,'source-rule');
});
