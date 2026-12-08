import {Router} from '../utils/router.js';
import {requireAuth,allowRoles} from '../middleware/auth.js';
import {pool} from '../config/db.js';
import {academicAccess,requireDepartment,forbidden} from '../services/academicAccess.js';
import {createRuleWithAudit,deleteRuleWithAudit,updateRuleWithAudit,validateRuleParams} from '../services/timetableRuleRegistry.js';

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
  if(scope.scope_type!==definition.scope_type)fail(400,`This rule must use the ${definition.scope_type} scope.`);
  if(!['strict','preferred','ignored'].includes(body.mode||definition.default_mode))fail(400,'Choose Strict, Preferred or Ignored.');
  if(body.mode==='ignored'&&!definition.can_ignore)fail(409,'This rule cannot be ignored.');
  const errors=validateRuleParams(definition.params_schema,body.params??{});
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
 if(existing.source==='system')fail(409,'System rules are read-only.');
 const definition=await definitionFor(existing.rule_code);
 const changes={};
 if(Object.hasOwn(body,'params')){const errors=validateRuleParams(definition.params_schema,body.params);if(errors.length)fail(400,errors.join(' '));changes.params=body.params;}
 if(Object.hasOwn(body,'mode')){if(!['strict','preferred','ignored'].includes(body.mode))fail(400,'Choose Strict, Preferred or Ignored.');if(body.mode==='ignored'&&!definition.can_ignore)fail(409,'This rule cannot be ignored.');changes.mode=body.mode;}
 if(Object.hasOwn(body,'weight'))changes.weight=validateWeight(body.weight);
 if(Object.hasOwn(body,'note')){if(typeof body.note!=='string'||body.note.length>2000)fail(400,'Rule note must be at most 2,000 characters.');changes.note=body.note;}
 if(!Object.keys(changes).length)fail(400,'Provide params, mode, weight, or note to update.');
 const saved=await inTransaction(db=>updateRuleWithAudit(db,req.params.id,changes,req.user.sub,body.reason||'Updated by coordinator.'));
 res.json({rule:saved});
});

timetableRulesRouter.delete('/rules/:id',async(req,res)=>{
 if(!UUID.test(req.params.id))fail(400,'Choose a valid rule ID.');
 const existing=(await pool.query('select * from timetable_rules where id=$1',[req.params.id])).rows[0];
 if(!existing)fail(404,'Rule not found.');
 await authorizeContext(req,existing.department_id);
 if(existing.source==='system')fail(409,'System rules are read-only.');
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
   const row={...valueForCreate({program:to.program,academic_year:to.academic_year,rule_code:original.rule_code,params:original.params,mode:original.mode,weight:original.weight,note:original.note,requested_by:req.user.sub,inherited_from_rule_id:original.id},to.department_id||null,newScope),
    source:'coordinator',status:'active',inherited_from_rule_id:original.id};
   saved.push(await createRuleWithAudit(db,row,req.user.sub,`Copied from ${from.academic_year} using rule ${original.id}.`));
  }
  return saved;
 });
 res.status(201).json({copied:copied.length,rules:copied,skipped:source.length-copied.length});
});

