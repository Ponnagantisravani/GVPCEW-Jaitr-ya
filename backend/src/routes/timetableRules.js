import {Router} from '../utils/router.js';
import {requireAuth,allowRoles} from '../middleware/auth.js';
import {pool} from '../config/db.js';
import {academicAccess,requireDepartment,forbidden} from '../services/academicAccess.js';
import {copyRuleWithAudit,createRuleWithAudit,deleteRuleWithAudit,updateRuleWithAudit,validateRuleParams} from '../services/timetableRuleRegistry.js';

export const timetableRulesRouter=Router();
timetableRulesRouter.use(requireAuth,allowRoles('academic_coordinator'));
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const validYear=value=>value==null||Number.isInteger(Number(value))&&Number(value)>=1&&Number(value)<=4;
const validSemester=value=>value==null||Number.isInteger(Number(value))&&Number(value)>=1&&Number(value)<=8;
async function authorizeContext(req,departmentId){
 if(departmentId){if(!UUID.test(departmentId))fail(400,'Choose a valid department.');await requireDepartment(req,departmentId);return;}
 if(!(await academicAccess(req)).institutionWide)throw forbidden('Institution-wide access is required to manage college-wide rules.');
}
async function definitionFor(code){
 const row=(await pool.query('select * from timetable_rule_definitions where code=$1',[code])).rows[0];
 if(!row)fail(400,'Choose a rule from the registered rule catalog.');
 return row;
}
function contextValues(body){
 const scopeType=String(body.scope_type||'').trim(),year=body.year_of_study==null?null:Number(body.year_of_study),semester=body.semester==null?null:Number(body.semester);
 if(!['always','college','department','year','semester','teacher','section','subject','room'].includes(scopeType))fail(400,'Choose a valid rule scope.');
 if(!validYear(year)||!validSemester(semester))fail(400,'Year or semester is outside the supported range.');
 if(['year','semester','teacher','section','subject','room'].includes(scopeType)&&!body.academic_year)fail(400,'Choose an academic year for this rule.');
 if(['teacher','section','subject','room'].includes(scopeType)&&!UUID.test(String(body.scope_ref||'')))fail(400,'Choose a valid item for this rule scope.');
 if(scopeType==='year'&&year==null||scopeType==='semester'&&semester==null)fail(400,'This scope needs its year or semester.');
 if(['always','college'].includes(scopeType)&&(year!=null||semester!=null||body.scope_ref))fail(400,'College-wide and always-enforced rules cannot have a narrower scope.');
 if(scopeType==='college'&&body.department_id)fail(400,'College-wide rules must not be limited to a department.');
 if(scopeType==='department'&&!body.department_id)fail(400,'Department rules need a department.');
 if(['year','semester','teacher','section','subject','room'].includes(scopeType)&&!body.department_id)fail(400,'Choose a department for this rule scope.');
 return {scope_type:scopeType,year_of_study:year,semester,scope_ref:body.scope_ref||null};
}
async function validateScopeReference(scope,departmentId){
 if(!scope.scope_ref)return;
 const result=scope.scope_type==='teacher'
  ?await pool.query('select department_id from faculty where id=$1 and active',[scope.scope_ref])
  :scope.scope_type==='section'
   ?await pool.query('select department_id from academic_sections where id=$1',[scope.scope_ref])
   :scope.scope_type==='room'
    ?await pool.query('select department_id from classrooms where id=$1 and active',[scope.scope_ref])
    :await pool.query(`select department_id from subjects where id=$1 union all
      select s.department_id from semester_subjects ss join syllabus_structures s on s.id=ss.structure_id where ss.id=$1 limit 1`,[scope.scope_ref]);
 if(!result.rows[0])fail(400,'The selected rule scope item no longer exists.');
 if(departmentId&&result.rows[0].department_id&&result.rows[0].department_id!==departmentId)throw forbidden('The selected rule scope item belongs to another department.');
}
async function validateForWrite(req,body,{requireCode=true}={}){
 const departmentId=body.department_id||null;
 await authorizeContext(req,departmentId);
 const scope=contextValues(body);
 const definition=requireCode?await definitionFor(body.rule_code):null;
 if(definition){
  if(definition.scope_type==='always')fail(409,'Always-enforced rule definitions are read-only.');
  const broadCoordinatorScope=['college','department','year','semester'].includes(scope.scope_type);
  if(!broadCoordinatorScope&&scope.scope_type!==definition.scope_type)fail(400,`This rule must use the ${definition.scope_type} scope.`);
  if(!['strict','preferred','ignored'].includes(body.mode||definition.default_mode))fail(400,'Choose Strict, Preferred or Ignored.');
  if(body.mode==='ignored'&&!definition.can_ignore)fail(409,'This rule cannot be ignored.');
  const schemaForCheck=broadCoordinatorScope&&scope.scope_type!==definition.scope_type?{...definition.params_schema,required:[]}:definition.params_schema;
  const errors=validateRuleParams(schemaForCheck,body.params??{});
  if(errors.length)fail(400,errors.join(' '));
 }
 await validateScopeReference(scope,departmentId);
 return {departmentId,scope,definition};
}
async function inTransaction(work){
 const client=await pool.connect();
 try{await client.query('begin');const result=await work(client);await client.query('commit');return result;}
 catch(error){await client.query('rollback');throw error;}finally{client.release();}
}
function valueForCreate(body,departmentId,scope){
 return {department_id:departmentId,program:body.program||null,academic_year:body.academic_year||null,
  year_of_study:scope.year_of_study,semester:scope.semester,scope_type:scope.scope_type,scope_ref:scope.scope_ref,
  rule_code:body.rule_code,params:body.params||{},mode:body.mode||'strict',weight:body.weight??0,
  source:'coordinator',requested_by:body.requested_by,status:'active',note:body.note||'',inherited_from_rule_id:body.inherited_from_rule_id||null};
}
function validateWeight(value){if(!Number.isInteger(Number(value))||Number(value)<0||Number(value)>1000000)fail(400,'Weight must be a whole number from 0 to 1,000,000.');return Number(value);}

timetableRulesRouter.get('/rules/definitions',async(req,res)=>{
 const {rows}=await pool.query('select code,title,description,scope_type,default_mode,can_ignore,params_schema,default_weight,evaluator_key from timetable_rule_definitions order by scope_type,title');
 res.json({definitions:rows});
});

timetableRulesRouter.get('/rules/change-log',async(req,res)=>{
 const {departmentId,academicYear,year,semester}=req.query;
 if(departmentId)await authorizeContext(req,departmentId);else if(!(await academicAccess(req)).institutionWide)throw forbidden('Choose a department.');
 const values=[departmentId||null,academicYear||null,year==null?null:Number(year),semester==null?null:Number(semester)];
 const {rows}=await pool.query(`select l.id,l.rule_id,l.rule_code,l.action,l.old_value,l.new_value,l.changed_by,l.reason,l.changed_at as created_at,d.title
  from rule_change_log l left join timetable_rule_definitions d on d.code=l.rule_code
  where (coalesce(l.new_value->>'department_id',l.old_value->>'department_id') is null or $1::uuid is null or coalesce(l.new_value->>'department_id',l.old_value->>'department_id')=$1::text)
   and ($2::text is null or coalesce(l.new_value->>'academic_year',l.old_value->>'academic_year') is null or coalesce(l.new_value->>'academic_year',l.old_value->>'academic_year')=$2)
   and ($3::int is null or coalesce((l.new_value->>'year_of_study')::int,(l.old_value->>'year_of_study')::int) is null or coalesce((l.new_value->>'year_of_study')::int,(l.old_value->>'year_of_study')::int)=$3)
   and ($4::int is null or coalesce((l.new_value->>'semester')::int,(l.old_value->>'semester')::int) is null or coalesce((l.new_value->>'semester')::int,(l.old_value->>'semester')::int)=$4)
  order by l.changed_at desc limit 100`,values);
 res.json({changes:rows});
});

timetableRulesRouter.get('/special-periods',async(req,res)=>{
 const {departmentId,academicYear,year,semester}=req.query;
 if(!departmentId||!academicYear)fail(400,'Choose department and academic year.');
 await authorizeContext(req,departmentId);
 const {rows}=await pool.query(`select * from special_periods where department_id=$1 and academic_year=$2
  and ($3::int is null or year_of_study is null or year_of_study=$3)
  and ($4::int is null or semester is null or semester=$4)
  order by year_of_study nulls first,name`,[departmentId,academicYear,year==null?null:Number(year),semester==null?null:Number(semester)]);
 res.json({specialPeriods:rows});
});

function specialPeriodValues(body){
 const name=String(body.name||'').trim(),periods=Number(body.periods_per_week),year=body.year_of_study==null?null:Number(body.year_of_study),sections=body.section_names==null?null:body.section_names;
 if(!name||name.length>100)fail(400,'Enter a special-period name under 100 characters.');
 if(!Number.isInteger(periods)||periods<1||periods>12)fail(400,'Periods per week must be from 1 to 12.');
 if(year!=null&&!validYear(year))fail(400,'Year is outside the supported range.');
 if(sections!=null&&(!Array.isArray(sections)||sections.some(value=>typeof value!=='string'||value.length>30)))fail(400,'Sections must be a list of section names.');
 if(body.teacher_id&&!UUID.test(String(body.teacher_id)))fail(400,'Choose a valid teacher.');
 const teacherSource=body.teacher_source||'selected';if(!['none','class_counsellor','hod_sheet','selected'].includes(teacherSource))fail(400,'Choose None, class counsellor, an HOD-sheet teacher, or a selected teacher.');
 if(teacherSource!=='none'&&!body.teacher_id)fail(400,'Select a faculty member for this special period.');
 const mode=body.mode||'strict';if(!['strict','preferred','ignored'].includes(mode))fail(400,'Choose Strict, Preferred or Ignored.');
 const placement=String(body.placement||'any');if(placement.length>80)fail(400,'Placement description is too long.');
 const placementDays=body.placement_days==null?[]:body.placement_days;if(!Array.isArray(placementDays)||placementDays.some(day=>!Number.isInteger(Number(day))||Number(day)<1||Number(day)>6))fail(400,'Choose valid days from Monday to Saturday.');
 if(placement==='only certain days'&&!placementDays.length)fail(400,'Choose at least one day for this special period.');
 return {name,periods,year,sections,teacherId:teacherSource==='none'?null:body.teacher_id||null,teacherSource,mode,placement,placementDays:[...new Set(placementDays.map(Number))],sameTime:Boolean(body.same_time),countsTowardTotal:body.counts_toward_total!==undefined?Boolean(body.counts_toward_total):true,weight:validateWeight(body.weight??0)};
}
async function validateSpecialTeacherSource(value,departmentId,academicYear,semester){
 if(!value.teacherId)return;
 if(!(await pool.query('select id from faculty where id=$1 and department_id=$2 and active',[value.teacherId,departmentId])).rowCount)fail(400,'Choose an active teacher from this department.');
 if(value.teacherSource==='hod_sheet'){
  const sheet=(await pool.query(`select data from coordinator_assignment_sheets where department_id=$1 and program='B.Tech' and academic_year=$2 order by updated_at desc limit 1`,[departmentId,academicYear])).rows[0];
  const assigned=new Set();for(const year of sheet?.data?.years||[])for(const term of year.semesters||[])if(semester==null||Number(term.semester)===Number(semester))for(const subject of term.subjects||[])for(const value of Object.values(subject.assignments||{}))for(const id of Array.isArray(value)?value:[value])if(id)assigned.add(String(id));
  if(!assigned.has(String(value.teacherId)))fail(400,'Choose a teacher assigned in the HOD sheet for this semester.');
 }
}
timetableRulesRouter.post('/special-periods',async(req,res)=>{
 const body=req.body||{},departmentId=body.department_id;await authorizeContext(req,departmentId);
 if(!body.academic_year)fail(400,'Choose an academic year.');
 const value=specialPeriodValues(body);
 await validateSpecialTeacherSource(value,departmentId,body.academic_year,body.semester);
 const row=(await pool.query(`insert into special_periods(department_id,program,academic_year,year_of_study,semester,name,section_names,periods_per_week,teacher_id,teacher_source,placement_days,mode,placement,same_time,counts_toward_total,weight)
  values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning *`,[departmentId,body.program||'B.Tech',body.academic_year,value.year,body.semester==null?null:Number(body.semester),value.name,value.sections,value.periods,value.teacherId,value.teacherSource,value.placementDays,value.mode,value.placement,value.sameTime,value.countsTowardTotal,value.weight])).rows[0];
 res.status(201).json({specialPeriod:row});
});
timetableRulesRouter.patch('/special-periods/:id',async(req,res)=>{
 if(!UUID.test(req.params.id))fail(400,'Choose a valid special-period ID.');
 const existing=(await pool.query('select * from special_periods where id=$1',[req.params.id])).rows[0];if(!existing)fail(404,'Special period not found.');
 await authorizeContext(req,existing.department_id);const value=specialPeriodValues({...existing,...req.body});
 const body={...existing,...req.body};
 await validateSpecialTeacherSource(value,existing.department_id,existing.academic_year,body.semester??existing.semester);
 const row=(await pool.query(`update special_periods set name=$2,year_of_study=$3,semester=$4,section_names=$5,periods_per_week=$6,teacher_id=$7,teacher_source=$8,placement_days=$9,mode=$10,placement=$11,same_time=$12,counts_toward_total=$13,weight=$14 where id=$1 returning *`,[existing.id,value.name,value.year,body.semester==null?null:Number(body.semester),value.sections,value.periods,value.teacherId,value.teacherSource,value.placementDays,value.mode,value.placement,value.sameTime,value.countsTowardTotal,value.weight])).rows[0];
 res.json({specialPeriod:row});
});
timetableRulesRouter.delete('/special-periods/:id',async(req,res)=>{
 if(!UUID.test(req.params.id))fail(400,'Choose a valid special-period ID.');const row=(await pool.query('select department_id from special_periods where id=$1',[req.params.id])).rows[0];if(!row)fail(404,'Special period not found.');await authorizeContext(req,row.department_id);await pool.query('delete from special_periods where id=$1',[req.params.id]);res.status(204).end();
});

timetableRulesRouter.get('/rules',async(req,res)=>{
 const {departmentId,program,academicYear,year,semester,status='active'}=req.query;
 if(!['active','pending_review','all'].includes(status))fail(400,'Choose a valid rule status.');
 if(year!=null&&!validYear(Number(year))||semester!=null&&!validSemester(Number(semester)))fail(400,'Year or semester is outside the supported range.');
 if(departmentId)await authorizeContext(req,departmentId);else if(!(await academicAccess(req)).institutionWide)throw forbidden('Choose a department.');
 const values=[departmentId||null,program||null,academicYear||null,year==null?null:Number(year),semester==null?null:Number(semester),status];
 const {rows}=await pool.query(`select r.*,d.title,d.description,d.params_schema,d.default_mode,d.can_ignore,d.evaluator_key
  from timetable_rules r join timetable_rule_definitions d on d.code=r.rule_code
  where ($1::uuid is null or r.department_id is null or r.department_id=$1)
   and ($2::text is null or r.program is null or r.program=$2)
   and ($3::text is null or r.academic_year is null or r.academic_year=$3)
   and ($4::int is null or r.year_of_study is null or r.year_of_study=$4)
   and ($5::int is null or r.semester is null or r.semester=$5)
   and ($6='all' or r.status=$6)
  order by r.scope_type,d.title,r.created_at`,values);
 res.json({rules:rows});
});

timetableRulesRouter.post('/rules/validate',async(req,res)=>{
 const definition=await definitionFor(req.body?.rule_code);
 const errors=validateRuleParams(definition.params_schema,req.body?.params??{});
 res.status(errors.length?400:200).json({valid:errors.length===0,errors});
});

timetableRulesRouter.post('/rules',async(req,res)=>{
 const body=req.body||{},validated=await validateForWrite(req,body);
 const weight=validateWeight(body.weight??validated.definition.default_weight);
 const mode=body.mode||validated.definition.default_mode;
 if(mode==='ignored'&&!validated.definition.can_ignore)fail(409,'This rule cannot be ignored.');
 const rule=valueForCreate({...body,mode,weight,requested_by:req.user.sub},validated.departmentId,validated.scope);
 const saved=await inTransaction(db=>createRuleWithAudit(db,rule,req.user.sub,body.reason||'Created by coordinator.'));
 res.status(201).json({rule:saved});
});

timetableRulesRouter.patch('/rules/:id',async(req,res)=>{
 if(!UUID.test(req.params.id))fail(400,'Choose a valid rule ID.');
 const body=req.body||{},existing=(await pool.query('select * from timetable_rules where id=$1',[req.params.id])).rows[0];
 if(!existing)fail(404,'Rule not found.');
 await authorizeContext(req,existing.department_id);
 if(existing.source==='system'&&existing.scope_type==='always')fail(409,'System rules are read-only.');
 const definition=await definitionFor(existing.rule_code);
 if(definition.scope_type==='always')fail(409,'Always-enforced rules are read-only.');
 const changes={};
 if(Object.hasOwn(body,'params')){const broadCoordinatorScope=['college','department','year','semester'].includes(existing.scope_type)&&existing.scope_type!==definition.scope_type;const schemaForCheck=broadCoordinatorScope?{...definition.params_schema,required:[]}:definition.params_schema;const errors=validateRuleParams(schemaForCheck,body.params);if(errors.length)fail(400,errors.join(' '));changes.params=body.params;}
 if(Object.hasOwn(body,'mode')){if(!['strict','preferred','ignored'].includes(body.mode))fail(400,'Choose Strict, Preferred or Ignored.');if(body.mode==='ignored'&&!definition.can_ignore)fail(409,'This rule cannot be ignored.');changes.mode=body.mode;}
 if(Object.hasOwn(body,'weight'))changes.weight=validateWeight(body.weight);
 if(Object.hasOwn(body,'note')){if(typeof body.note!=='string'||body.note.length>2000)fail(400,'Rule note must be at most 2,000 characters.');changes.note=body.note;}
 if(!Object.keys(changes).length)fail(400,'Provide params, mode, weight, or note to update.');
 const saved=await inTransaction(db=>updateRuleWithAudit(db,req.params.id,changes,req.user.sub,body.reason||'Updated by coordinator.'));
 res.json({rule:saved});
});

timetableRulesRouter.post('/rules/seed-defaults',async(req,res)=>{
 const {department_id,program='B.Tech',academic_year,year_of_study,semester}=req.body||{};
 if(!department_id||!academic_year||!semester)fail(400,'Choose department, academic year, and semester.');
 const access=await requireDepartment(req,department_id);
 const created=[];
 await inTransaction(async db=>{
  const ensure=async(rule)=>{
   const exists=(await db.query(`select 1 from timetable_rules where department_id is not distinct from $1::uuid and academic_year is not distinct from $2::text and semester is not distinct from $3::int and scope_type=$4 and rule_code=$5 limit 1`,[rule.department_id??null,rule.academic_year??null,rule.semester??null,rule.scope_type,rule.rule_code])).rowCount;
   if(!exists)created.push(await createRuleWithAudit(db,{...rule,program:rule.program??program,requested_by:req.user.sub,status:'active'},req.user.sub,'Seeded baseline timetable rule.'));
  };
  if(access.institutionWide){
   await ensure({department_id:null,program:null,academic_year:null,year_of_study:null,semester:null,scope_type:'college',rule_code:'lab_start_slots',params:{starts:['8:40','12:00']},mode:'strict',weight:0,source:'coordinator',note:'Keeps 3-hour labs inside a half-day.'});
   await ensure({department_id:null,program:null,academic_year:null,year_of_study:null,semester:null,scope_type:'college',rule_code:'free_period_after_lab',params:{periods:1},mode:'preferred',weight:5,source:'coordinator',note:'A recovery period after lab teaching.'});
   await ensure({department_id:null,program:null,academic_year:null,year_of_study:null,semester:null,scope_type:'college',rule_code:'max_periods_per_day',params:{max:5},mode:'strict',weight:0,source:'coordinator',note:'Keeps one teacher from being overloaded.'});
   await ensure({department_id:null,program:null,academic_year:null,year_of_study:null,semester:null,scope_type:'college',rule_code:'max_sections_in_labs',params:{max:3},mode:'strict',weight:0,source:'coordinator',note:'Limits concurrent sections using lab venues.'});
  }
  await ensure({department_id,program,academic_year:null,year_of_study:null,semester:null,scope_type:'department',rule_code:'lab_room_lock',params:{},mode:'strict',weight:0,source:'coordinator',note:'Labs use their configured primary and alternate pools from Lab setup.'});
  await ensure({department_id,program,academic_year,year_of_study:year_of_study?Number(year_of_study):null,semester:Number(semester),scope_type:'semester',rule_code:'elective_sync',params:{},mode:'strict',weight:0,source:'coordinator',note:'Synchronized elective groups run together across sections.'});
  await ensure({department_id,program,academic_year,year_of_study:year_of_study?Number(year_of_study):null,semester:Number(semester),scope_type:'semester',rule_code:'lunch_shift',params:{to_time:'12:00',max_days:1},mode:'strict',weight:0,source:'coordinator',note:'Only when needed, and at most the allowed days per section.'});
  await ensure({department_id,program,academic_year,year_of_study:year_of_study?Number(year_of_study):null,semester:Number(semester),scope_type:'semester',rule_code:'subject_once_per_day',params:{},mode:'preferred',weight:5,source:'coordinator',note:'Stronger for named teachers on the Teacher rules page.'});
  await ensure({department_id,program,academic_year,year_of_study:year_of_study?Number(year_of_study):null,semester:Number(semester),scope_type:'semester',rule_code:'no_back_to_back',params:{days_allowed:0},mode:'preferred',weight:5,source:'coordinator',note:'Leave a gap between a teacher’s classes where possible.'});
 });
 res.json({seeded:created.length,rules:created});
});

timetableRulesRouter.delete('/rules/:id',async(req,res)=>{
 if(!UUID.test(req.params.id))fail(400,'Choose a valid rule ID.');
 const existing=(await pool.query('select * from timetable_rules where id=$1',[req.params.id])).rows[0];
 if(!existing)fail(404,'Rule not found.');
 await authorizeContext(req,existing.department_id);
 if(existing.source==='system'&&existing.scope_type==='always')fail(409,'System rules are read-only.');
 const definition=await definitionFor(existing.rule_code);
 if(!definition.can_ignore)fail(409,'This rule cannot be removed.');
 await inTransaction(db=>deleteRuleWithAudit(db,req.params.id,req.user.sub,req.body?.reason||'Deleted by coordinator.'));
 res.status(204).end();
});

timetableRulesRouter.post('/rules/copy',async(req,res)=>{
 const body=req.body||{},from=body.from||{},to=body.to||{};
 await authorizeContext(req,from.department_id||null);await authorizeContext(req,to.department_id||null);
 for(const context of [from,to]){
  if(context.year_of_study!=null&&!validYear(Number(context.year_of_study))||context.semester!=null&&!validSemester(Number(context.semester)))fail(400,'Source and destination year or semester is invalid.');
  if(!context.academic_year)fail(400,'Choose an academic year for the source and destination.');
 }
 const source=(await pool.query(`select * from timetable_rules where department_id is not distinct from $1::uuid
   and program is not distinct from $2::text and academic_year=$3
   and year_of_study is not distinct from $4::int and semester is not distinct from $5::int and status='active' order by created_at`,
  [from.department_id||null,from.program||null,from.academic_year,from.year_of_study==null?null:Number(from.year_of_study),from.semester==null?null:Number(from.semester)])).rows;
 const copied=await inTransaction(async db=>{
  const saved=[];
  for(const original of source){
   if(original.scope_ref&&from.department_id!==to.department_id)continue;
   if(original.scope_ref&&['section','subject','room'].includes(original.scope_type)&&(from.year_of_study!==to.year_of_study||from.semester!==to.semester))continue;
   const definition=await definitionFor(original.rule_code),newScope={scope_type:original.scope_type,year_of_study:to.year_of_study==null?original.year_of_study:Number(to.year_of_study),semester:to.semester==null?original.semester:Number(to.semester),scope_ref:original.scope_ref};
   if(original.scope_type==='year'&&newScope.year_of_study==null||original.scope_type==='semester'&&newScope.semester==null)continue;
   if(validateRuleParams(definition.params_schema,original.params).length)continue;
   const row={...original,...valueForCreate({program:to.program,academic_year:to.academic_year,rule_code:original.rule_code,params:original.params,mode:original.mode,weight:original.weight,note:original.note,requested_by:req.user.sub,inherited_from_rule_id:original.id},to.department_id||null,newScope)};
   saved.push(await copyRuleWithAudit(db,original,row,req.user.sub,`Copied from ${from.academic_year} using rule ${original.id}.`));
  }
  return saved;
 });
 res.status(201).json({copied:copied.length,rules:copied,skipped:source.length-copied.length});
});

