function matchesType(value,type){
 const types=Array.isArray(type)?type:[type];
 return types.some(item=>item==='integer'?Number.isInteger(value):item==='number'?typeof value==='number'&&Number.isFinite(value):item==='null'?value===null:item==='array'?Array.isArray(value):item==='object'?value!==null&&typeof value==='object'&&!Array.isArray(value):typeof value===item);
}

export function validateRuleParams(schema,value,path='$'){
 const errors=[];
 if(!schema||typeof schema!=='object')return ['Rule definition has an invalid parameter schema.'];
 if(!matchesType(value,schema.type||'object'))return [`${path} must be ${Array.isArray(schema.type)?schema.type.join(' or '):schema.type||'an object'}.`];
 if(Array.isArray(value)){
  if(Number.isInteger(schema.minItems)&&value.length<schema.minItems)errors.push(`${path} needs at least ${schema.minItems} item(s).`);
  if(Number.isInteger(schema.maxItems)&&value.length>schema.maxItems)errors.push(`${path} allows at most ${schema.maxItems} item(s).`);
  if(schema.items)for(let index=0;index<value.length;index++)errors.push(...validateRuleParams(schema.items,value[index],`${path}[${index}]`));
  return errors;
 }
 if(typeof value==='number'){
  if(Number.isFinite(schema.minimum)&&value<schema.minimum)errors.push(`${path} must be at least ${schema.minimum}.`);
  if(Number.isFinite(schema.maximum)&&value>schema.maximum)errors.push(`${path} must be at most ${schema.maximum}.`);
 }
 if(typeof value==='string'){
  if(Number.isInteger(schema.minLength)&&value.length<schema.minLength)errors.push(`${path} is too short.`);
  if(Number.isInteger(schema.maxLength)&&value.length>schema.maxLength)errors.push(`${path} is too long.`);
 }
 if(Array.isArray(schema.enum)&&!schema.enum.includes(value))errors.push(`${path} must be one of: ${schema.enum.join(', ')}.`);
 if(value&&typeof value==='object'&&!Array.isArray(value)){
  for(const key of schema.required||[])if(!Object.hasOwn(value,key))errors.push(`${path}.${key} is required.`);
  for(const [key,child] of Object.entries(schema.properties||{}))if(Object.hasOwn(value,key))errors.push(...validateRuleParams(child,value[key],`${path}.${key}`));
  if(schema.additionalProperties===false)for(const key of Object.keys(value))if(!Object.hasOwn(schema.properties||{},key))errors.push(`${path}.${key} is not allowed.`);
 }
 return errors;
}

export function ruleAuditValue(rule){
 if(!rule)return null;
 return {department_id:rule.department_id??null,program:rule.program??null,academic_year:rule.academic_year??null,
  year_of_study:rule.year_of_study??null,semester:rule.semester??null,scope_type:rule.scope_type,
  scope_ref:rule.scope_ref??null,rule_code:rule.rule_code,params:rule.params,mode:rule.mode,weight:rule.weight,
  source:rule.source,status:rule.status,note:rule.note,inherited_from_rule_id:rule.inherited_from_rule_id??null};
}

export async function createRuleWithAudit(db,rule,changedBy,reason=''){
 const saved=(await db.query(`insert into timetable_rules
  (department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,requested_by,status,note,inherited_from_rule_id)
  values($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16) returning *`,
 [rule.department_id??null,rule.program??null,rule.academic_year??null,rule.year_of_study??null,rule.semester??null,
  rule.scope_type,rule.scope_ref??null,rule.rule_code,JSON.stringify(rule.params||{}),rule.mode,rule.weight,
  rule.source||'coordinator',rule.requested_by??changedBy,rule.status||'active',rule.note||'',rule.inherited_from_rule_id??null])).rows[0];
 await db.query(`insert into rule_change_log(rule_id,rule_code,action,old_value,new_value,changed_by,reason)
  values($1,$2,$3,null,$4::jsonb,$5,$6)`,[saved.id,saved.rule_code,rule.inherited_from_rule_id?'copy':'create',JSON.stringify(ruleAuditValue(saved)),changedBy,reason]);
 return saved;
}

export async function copyRuleWithAudit(db,original,destination,changedBy,reason=''){
 const copy={...original,department_id:destination.department_id??null,program:destination.program??original.program??null,
  academic_year:destination.academic_year,year_of_study:destination.year_of_study??original.year_of_study??null,
  semester:destination.semester??original.semester??null,source:'coordinator',requested_by:changedBy,status:'active',
  inherited_from_rule_id:original.id};
 return createRuleWithAudit(db,copy,changedBy,reason);
}

export async function updateRuleWithAudit(db,id,changes,changedBy,reason=''){
 const current=(await db.query('select * from timetable_rules where id=$1 for update',[id])).rows[0];
 if(!current)return null;
 const next={...current,...changes,updated_at:new Date()};
 const saved=(await db.query(`update timetable_rules set params=$2::jsonb,mode=$3,weight=$4,note=$5,updated_at=now()
  where id=$1 returning *`,[id,JSON.stringify(next.params),next.mode,next.weight,next.note||''])).rows[0];
 await db.query(`insert into rule_change_log(rule_id,rule_code,action,old_value,new_value,changed_by,reason)
  values($1,$2,'update',$3::jsonb,$4::jsonb,$5,$6)`,[id,current.rule_code,JSON.stringify(ruleAuditValue(current)),JSON.stringify(ruleAuditValue(saved)),changedBy,reason]);
 return saved;
}

export async function deleteRuleWithAudit(db,id,changedBy,reason=''){
 const current=(await db.query('select * from timetable_rules where id=$1 for update',[id])).rows[0];
 if(!current)return null;
 await db.query(`insert into rule_change_log(rule_id,rule_code,action,old_value,new_value,changed_by,reason)
  values($1,$2,'delete',$3::jsonb,null,$4,$5)`,[id,current.rule_code,JSON.stringify(ruleAuditValue(current)),changedBy,reason]);
 await db.query('delete from timetable_rules where id=$1',[id]);
 return current;
}
