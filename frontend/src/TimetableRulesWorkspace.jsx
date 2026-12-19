import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {AlertCircle,Check,ChevronDown,Copy,Plus,Save,Search,Trash2,Users} from 'lucide-react';
import {api} from './api.js';
import './timetable-rules.css';

const DAYS=['Mon','Tue','Wed','Thu','Fri','Sat'];
const PERIODS=['8:40','9:30','10:20','11:10','12:00','12:50','1:40'];
const MODES=['strict','preferred','ignored'];
const ROMAN=['','I','II','III','IV'];
const AVAILABILITY=[['anytime','Anytime'],['mornings','Mornings only'],['afternoons','Afternoons only'],['only_these_times','Only at these times'],['busy_at_these_times','Busy at these times'],['custom','Custom days and times']];
const blankGrid=()=>Object.fromEntries(DAYS.map((_,d)=>[String(d+1),Object.fromEntries(PERIODS.map((_,p)=>[String(p+1),p!==3]))]));
const labelMode=value=>({strict:'Strict',preferred:'Preferred',ignored:'Ignored'}[value]||'Strict');
const errText=error=>error?.response?.data?.message||error?.message||'Could not save. Please try again.';

export function understood(mode,matrix,legacy=''){
 if(legacy&&!matrix)return `Old note: ${legacy}`;
 if(mode==='anytime')return 'Any day, all teaching periods.';
 if(mode==='mornings')return 'All days, 8:40 to 11:10.';
 if(mode==='afternoons')return 'All days, 12:00 to 2:30.';
 const allowed=[];
 for(const [day,cells] of Object.entries(matrix||{}))for(const [period,on] of Object.entries(cells||{}))if(on&&Number(period)!==4)allowed.push(`${DAYS[Number(day)-1]} ${PERIODS[Number(period)-1]}`);
 if(mode==='busy_at_these_times')return `${allowed.length?`Blocked: ${allowed.join(', ')}.`:'No blocked times listed.'}`;
 return `${allowed.length?`Allowed: ${allowed.join(', ')}.`:'No times selected yet.'}`;
}

export function legacyMatrix(value){
 const text=typeof value==='string'?value:typeof value?.text==='string'?value.text:'';
 if(!text)return {mode:'anytime',matrix:blankGrid(),legacy:''};
 const matrix=blankGrid();
 const dayMatch=text.match(/(mon|tue|wed|thu|fri|sat)[a-z]*\s*(?:-|to)\s*(mon|tue|wed|thu|fri|sat)[a-z]*/i);
 const periodMatch=text.match(/p(\d)\s*(?:-|to)\s*p?(\d)/i);
 const days=['mon','tue','wed','thu','fri','sat'];
 let selectedDays=days;
 if(dayMatch){const a=days.indexOf(dayMatch[1].toLowerCase()),b=days.indexOf(dayMatch[2].toLowerCase());if(a>=0&&b>=a)selectedDays=days.slice(a,b+1);}
 let selectedPeriods=PERIODS.map((_,i)=>i+1).filter(p=>p!==4);
 if(periodMatch){const a=Number(periodMatch[1]),b=Number(periodMatch[2]);selectedPeriods=selectedPeriods.filter(p=>p>=a&&p<=b);}
 const noFirst=/no\s*(?:at\s*)?8:40|not\s*at\s*8:40/i.test(text);
 for(let d=1;d<=6;d++)for(let p=1;p<=7;p++)matrix[d][p]=p!==4&&selectedDays.includes(days[d-1])&&selectedPeriods.includes(p)&&!(noFirst&&p===1);
 return {mode:'custom',matrix,legacy:text};
}

const availabilityModeOf=row=>{
 const parsed=legacyMatrix(row?.availability),hasMatrix=row?.day_period_matrix&&Object.keys(row.day_period_matrix).length;
 return hasMatrix?row.availability_mode||'custom':parsed.legacy?parsed.mode:row?.availability_mode||parsed.mode;
};

export function RuleModeSeg({value,canIgnore=true,disabled=false,ariaLabel='Rule mode',onChange}){
 return <div className="trw-seg" role="group" aria-label={ariaLabel}>
  {MODES.map(mode=>{
   const active=value===mode;
   const locked=disabled||(mode==='ignored'&&!canIgnore);
   return <button type="button" key={mode} disabled={locked} className={`trw-seg-btn ${active?`active ${mode}`:''}`} aria-pressed={active} onClick={()=>{if(!active&&!locked)onChange(mode);}}>{labelMode(mode)}</button>;
  })}
 </div>;
}

function sourceBadgeFor(rule){
 if(rule.scope_type==='college')return {cls:'college',label:'COLLEGE'};
 if(rule.source==='faculty_request')return {cls:'faculty',label:'FACULTY REQUEST'};
 if(rule.source==='hod')return {cls:'hod',label:'HOD'};
 return {cls:'coordinator',label:'COORDINATOR'};
}

function teacherSourceLabel(item,faculty){
 if(item.teacher_source==='none'||!item.teacher_id&&item.teacher_source!=='class_counsellor'&&item.teacher_source!=='hod_sheet'){
  return item.teacher_source==='class_counsellor'?'Class counsellor':item.teacher_source==='hod_sheet'?'From HOD sheet':'None';
 }
 if(item.teacher_source==='class_counsellor')return 'Class counsellor';
 if(item.teacher_source==='hod_sheet'&&!item.teacher_id)return 'From HOD sheet';
 return faculty.find(p=>String(p.id)===String(item.teacher_id))?.full_name||'Assigned teacher';
}

function placementText(item){
 if(!item.placement||item.placement==='any')return 'Any, last period preferred';
 if(item.placement==='only last period')return 'Only last period (1:40)';
 if(item.placement==='not at 8:40')return 'Not at 8:40';
 if(item.placement==='only certain days'&&item.placement_days?.length){
  return `Only ${item.placement_days.map(d=>DAYS[Number(d)-1]||`D${d}`).join(', ')}`;
 }
 return item.placement;
}

function weightLevelLabel(weight){
 const w=Number(weight)||0;
 if(w>=5)return 'High';
 if(w>=3)return 'Medium';
 return 'Low';
}

export function TimetableRulesWorkspace({initialPage='teachers',onNavigate}){
 const [departments,setDepartments]=useState([]),[departmentId,setDepartmentId]=useState('');
 const [faculty,setFaculty]=useState([]),[workload,setWorkload]=useState([]),[availability,setAvailability]=useState([]),[firstHourDrafts,setFirstHourDrafts]=useState({});
 const [rules,setRules]=useState([]),[priorRules,setPriorRules]=useState([]),[definitions,setDefinitions]=useState([]);
 const [log,setLog]=useState([]),[specials,setSpecials]=useState([]),[requests,setRequests]=useState([]);
 const [gridSetting,setGridSetting]=useState(null);
 const [academicYear,setAcademicYear]=useState('2026-2027'),[year,setYear]=useState(2),[semester,setSemester]=useState(1);
 const [page,setPage]=useState(initialPage),[query,setQuery]=useState(''),[expanded,setExpanded]=useState(''),[draft,setDraft]=useState(null);
 const [error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 const [showAdd,setShowAdd]=useState(false),[newRule,setNewRule]=useState({rule_code:'',scope_type:'department',mode:'strict',params:{}}),[selectedTeachers,setSelectedTeachers]=useState([]);
 const [specialDraft,setSpecialDraft]=useState(null),[copySource,setCopySource]=useState(null);
 const [paramEdits,setParamEdits]=useState({});
 const [failedRunRuleNav,setFailedRunRuleNav]=useState(null);
 const seededContextsRef=useRef(new Set());

 const department=departments.find(item=>String(item.id)===departmentId);
 const previousSemester=Number(semester)===1?8:Number(semester)-1;
 const context={department_id:departmentId,program:'B.Tech',academic_year:academicYear,year_of_study:Number(year),semester:Number(semester)};

 const loadBase=useCallback(async()=>{
  setError('');
  try{
   const [deptResponse,definitionResponse]=await Promise.all([
    api.get('/faculty',{params:{active:true}}),
    api.get('/timetable/rules/definitions')
   ]);
   const rows=deptResponse.data.departments||[];
   setDepartments(rows);
   setDefinitions(definitionResponse.data.definitions||[]);
   setDepartmentId(current=>current||String(rows[0]?.id||''));
  }catch(e){setError(errText(e));}
 },[]);

 const loadContext=useCallback(async()=>{
  if(!departmentId)return;
  setError('');
  try{
   const [facultyResponse,workloadResponse,availabilityResponse,ruleResponse,priorRuleResponse,specialResponse,reqResponse,gridResponse,changesResponse]=await Promise.all([
    api.get('/faculty',{params:{department:department?.name||'',active:true}}),
    api.get('/timetable/teacher-workload',{params:{departmentId,academicYear,semester}}),
    api.get('/timetable/teacher-availability',{params:{departmentId,academicYear,semester}}),
    api.get('/timetable/rules',{params:{departmentId,program:'B.Tech',academicYear,year,semester,status:'all'}}),
    api.get('/timetable/rules',{params:{departmentId,program:'B.Tech',academicYear,year,semester:previousSemester,status:'all'}}),
    api.get('/timetable/special-periods',{params:{departmentId,academicYear,year,semester}}),
    api.get('/timetable/teacher-requests',{params:{departmentId}}).catch(()=>({data:{requests:[]}})),
    api.get('/timetable/generation-settings',{params:{departmentId,academicYear,semester,year}}).catch(()=>({data:{settings:[]}})),
    api.get('/timetable/rules/change-log',{params:{departmentId,academicYear,year,semester}})
   ]);
   let loadedRules=ruleResponse.data.rules||[];
   const seedKey=`${departmentId}:${academicYear}:${year}:${semester}`;
   if(!loadedRules.length&&!seededContextsRef.current.has(seedKey)){
    seededContextsRef.current.add(seedKey);
    try{
     await api.post('/timetable/rules/seed-defaults',context);
     const refetched=await api.get('/timetable/rules',{params:{departmentId,program:'B.Tech',academicYear,year,semester,status:'all'}});
     loadedRules=refetched.data.rules||[];
    }catch{/* ignore seed errors if readonly */}
   }
   const facultyRows=facultyResponse.data.faculty||[],availabilityRows=availabilityResponse.data.availability||[];
   setFaculty(facultyRows);
   setWorkload(workloadResponse.data.workload||[]);
   setAvailability(availabilityRows);
   setRules(loadedRules);
   const teacherLimits=new Map(loadedRules.filter(rule=>rule.rule_code==='first_hour_caps'&&rule.scope_type==='teacher').map(rule=>[String(rule.scope_ref),rule.params?.max_theory]));
   const availabilityLimits=new Map(availabilityRows.map(row=>[String(row.faculty_id),row.first_period_limit]));
   setFirstHourDrafts(Object.fromEntries(facultyRows.map(person=>{
    const id=String(person.id),limit=teacherLimits.get(id)??availabilityLimits.get(id);
    return [id,limit===null||limit===undefined?'':String(limit)];
   })));
   setPriorRules(priorRuleResponse.data.rules||[]);
   setSpecials(specialResponse.data.specialPeriods||[]);
   setRequests(reqResponse.data.requests||[]);
   setGridSetting(gridResponse.data.settings?.[0]?.settings||null);
   setLog(changesResponse.data.changes||[]);
   setParamEdits({});
  }catch(e){setError(errText(e));}
 },[departmentId,department?.name,academicYear,year,semester,previousSemester]);

 useEffect(()=>{loadBase();},[loadBase]);
 useEffect(()=>{loadContext();},[loadContext]);
 useEffect(()=>{
  try{
   const saved=JSON.parse(sessionStorage.getItem('gvpcew_failed_run_rule_nav')||'null');
   if(!saved?.ruleId)return;
   setFailedRunRuleNav(saved);setPage('rules');
   if(saved.departmentId)setDepartmentId(String(saved.departmentId));
   if(saved.academicYear)setAcademicYear(String(saved.academicYear));
   if(saved.year)setYear(Number(saved.year));
   if(saved.semester)setSemester(Number(saved.semester));
  }catch{}
 },[]);
 useEffect(()=>{
  if(!failedRunRuleNav?.ruleId||!rules.length)return;
  const node=document.querySelector(`[data-failed-rule-id="${CSS.escape(String(failedRunRuleNav.ruleId))}"]`);
  if(node){node.scrollIntoView({behavior:'smooth',block:'center'});}
 },[failedRunRuleNav,rules,page]);

 const teacherRules=rules.filter(rule=>rule.scope_type==='teacher');
 const visibleFaculty=useMemo(()=>faculty.filter(person=>String(person.full_name||person.name||'').toLowerCase().includes(query.toLowerCase())),[faculty,query]);

 function firstGrid(value){
  const grid=blankGrid();
  for(const [day,cells] of Object.entries(value||{}))for(const [period,enabled] of Object.entries(cells||{}))if(grid[day]&&period!=='4'&&typeof enabled==='boolean')grid[day][period]=enabled;
  return grid;
 }

 const openTeacher=teacher=>{
  const saved=availability.find(row=>String(row.faculty_id)===String(teacher.id));
  const old=legacyMatrix(saved?.availability);
  const mode=availabilityModeOf(saved);
  const matrix=saved?.day_period_matrix||saved?.availability?.matrix||old.matrix;
  const personal=teacherRules.filter(rule=>String(rule.scope_ref)===String(teacher.id));
  const firstHourRule=personal.find(rule=>rule.rule_code==='first_hour_caps');
  setExpanded(String(teacher.id));
  setDraft({teacher,mode,matrix:firstGrid(matrix),legacy:saved&&!saved.day_period_matrix?old.legacy:'',availabilityRuleMode:saved?.availability_rule_mode||'strict',firstPeriodLimit:Number(firstHourRule?.params?.max_theory??saved?.first_period_limit??6),maxPerWeek:Number(saved?.max_periods_per_week)||30,rules:personal});
 };

 const saveFirstHourRule=async(teacherId,limit)=>{
  const existing=teacherRules.find(rule=>rule.rule_code==='first_hour_caps'&&String(rule.scope_ref)===String(teacherId));
  const params={max_lab:1,max_total:7,...(existing?.params||{}),max_theory:limit};
  if(existing)await api.patch(`/timetable/rules/${existing.id}`,{params,reason:'Updated first-hour weekly limit.'});
  else await api.post('/timetable/rules',{...context,scope_type:'teacher',scope_ref:String(teacherId),rule_code:'first_hour_caps',params,mode:'strict',weight:0,note:'Teacher first-hour weekly limit.'});
 };

 const saveFirstHourLimit=async(person,rawValue)=>{
  if(rawValue===''||rawValue===null||rawValue===undefined)return;
  const limit=Number(rawValue);
  if(!Number.isInteger(limit)||limit<0||limit>7){setError('Enter a first-hour limit from 0 to 7.');return;}
  setBusy(true);setError('');
  try{
   await saveFirstHourRule(person.id,limit);
   await loadContext();
   setNotice(`First-hour limit saved for ${person.full_name||person.name}.`);
  }catch(e){setError(errText(e));}finally{setBusy(false);}
 };

 const saveTeacher=async()=>{
  if(!draft)return;
  setBusy(true);setError('');
  try{
   await api.put('/timetable/teacher-availability',{departmentId,academicYear,semester:Number(semester),teacherId:draft.teacher.id,mode:draft.mode,constraintMode:draft.availabilityRuleMode,matrix:draft.matrix,firstPeriodLimit:Math.min(6,draft.firstPeriodLimit),maxPerWeek:draft.maxPerWeek});
   await saveFirstHourRule(draft.teacher.id,draft.firstPeriodLimit);
   await loadContext();
   setNotice('Teacher availability saved for this semester.');
  }catch(e){setError(errText(e));}finally{setBusy(false);}
 };

 const addRule=async payload=>{
  setBusy(true);setError('');
  try{
   await api.post('/timetable/rules',{...context,...payload});
   setShowAdd(false);
   setNotice('Rule saved and recorded in the change log.');
   await loadContext();
  }catch(e){setError(errText(e));}finally{setBusy(false);}
 };

 const updateRule=async(rule,changes)=>{
  setBusy(true);setError('');
  try{
   await api.patch(`/timetable/rules/${rule.id}`,changes);
   setNotice('Rule updated and recorded in the change log.');
   await loadContext();
  }catch(e){setError(errText(e));}finally{setBusy(false);}
 };

 const copyRules=async()=>{
  if(!copySource)return;
  try{
   const response=await api.post('/timetable/rules/copy',{from:{department_id:copySource.department_id||null,program:'B.Tech',academic_year:copySource.academic_year,year_of_study:Number(copySource.year_of_study),semester:Number(copySource.semester)},to:context});
   setNotice(`Copied ${response.data.copied} rules; ${response.data.skipped} were skipped.`);
   setCopySource(null);
   await loadContext();
  }catch(e){setError(errText(e));}
 };

 const saveSpecial=async()=>{
  if(!specialDraft)return;
  setBusy(true);setError('');
  try{
   const payload={
    ...specialDraft,
    ...context,
    year_of_study:specialDraft.year_of_study===''||specialDraft.year_of_study==null?null:Number(specialDraft.year_of_study),
    section_names:String(specialDraft.section_text||'').split(',').map(v=>v.trim()).filter(Boolean),
    periods_per_week:Number(specialDraft.periods_per_week||1),
    teacher_id:specialDraft.teacher_id||null,
    placement_days:(specialDraft.placement_days||[]).map(Number),
    counts_toward_total:specialDraft.counts_toward_total!==false
   };
   if(payload.id)await api.patch(`/timetable/special-periods/${payload.id}`,payload);
   else await api.post('/timetable/special-periods',payload);
   setSpecialDraft(null);
   setNotice('Special period saved for this semester.');
   await loadContext();
  }catch(e){setError(errText(e));}finally{setBusy(false);}
 };

 const updateSpecialInline=async(item,changes)=>{
  setBusy(true);setError('');
  try{
   await api.patch(`/timetable/special-periods/${item.id}`,{...item,...changes});
   setNotice(`Updated ${item.name}.`);
   await loadContext();
  }catch(e){setError(errText(e));}finally{setBusy(false);}
 };

 const saveBulk=async()=>{
  const definition=definitions.find(item=>item.code===newRule.rule_code);
  if(!definition||!selectedTeachers.length){setError('Choose a rule and at least one teacher.');return;}
  for(const teacherId of selectedTeachers)await addRule({...newRule,scope_type:'teacher',scope_ref:teacherId,params:newRule.params});
  setSelectedTeachers([]);
  setNotice('Rule added to selected teachers.');
 };

 const reviewRequest=async(id,status)=>{
  setBusy(true);setError('');
  try{
   await api.patch(`/timetable/teacher-requests/${id}`,{status,note:`Reviewed by coordinator (${status}).`});
   setNotice(`Request ${status}.`);
   await loadContext();
  }catch(e){setError(errText(e));}finally{setBusy(false);}
 };

 const rulesByGroup=useMemo(()=>({
  college:rules.filter(r=>['college','always'].includes(r.scope_type)),
  department:rules.filter(r=>r.scope_type==='department'),
  semester:rules.filter(r=>['semester','year'].includes(r.scope_type)||(r.scope_type==='teacher'&&r.source==='faculty_request'))
 }),[rules]);

 const teacherSpecificCount=useMemo(()=>{
  const ids=new Set([
   ...teacherRules.map(r=>String(r.scope_ref)),
   ...availability.map(a=>String(a.faculty_id))
  ].filter(Boolean));
  return ids.size;
 },[teacherRules,availability]);

 const changedFromPrevious=rule=>{
  const old=priorRules.find(item=>item.scope_type===rule.scope_type&&item.rule_code===rule.rule_code&&String(item.scope_ref||'')===String(rule.scope_ref||''));
  if(!old)return null;
  if(old.mode!==rule.mode)return {label:`Changed from Sem ${previousSemester}`,diff:`${rule.title||rule.rule_code}: ${labelMode(old.mode)} → ${labelMode(rule.mode)}`};
  if(JSON.stringify(old.params)!==JSON.stringify(rule.params)||Number(old.weight)!==Number(rule.weight))return {label:`Changed from Sem ${previousSemester}`,diff:`${rule.title||rule.rule_code} updated`};
  return null;
 };

 const summaryChanges=useMemo(()=>{
  const diffs=rules.map(r=>changedFromPrevious(r)?.diff).filter(Boolean);
  if(diffs.length)return diffs.slice(0,5);
  return log.slice(0,4).map(item=>`${item.title||item.rule_code||'Rule'} (${item.action})`);
 },[rules,priorRules,log,previousSemester]);

 const weeklyTotalPeriods=useMemo(()=>{
  const dCount=(gridSetting?.days||[1,2,3,4,5,6]).length||6;
  const pCount=Number(gridSetting?.periodsPerDay)||6;
  return dCount*pCount;
 },[gridSetting]);

 const alwaysDefs=useMemo(()=>definitions.filter(d=>d.scope_type==='always'),[definitions]);

 const renderParamWidget=rule=>{
  const code=rule.evaluator_key||rule.rule_code;
  const params=rule.params||{};
  if(code==='lab_room_lock'){
   return <button type="button" className="trw-inline-btn" onClick={()=>onNavigate?.('Rooms and Labs')}>Open Lab setup</button>;
  }
  if(code==='lab_start_slots'){
   const val=paramEdits[rule.id]??(Array.isArray(params.starts)?params.starts.join(' and '):'8:40 and 12:00');
   return <input className="trw-inline-text" aria-label="Allowed lab starts" value={val}
    onChange={e=>setParamEdits({...paramEdits,[rule.id]:e.target.value})}
    onBlur={()=>{
     const tokens=String(val).split(/,|and|\s+/).map(s=>s.trim()).filter(Boolean);
     if(tokens.length&&JSON.stringify(tokens)!==JSON.stringify(params.starts||[])){
      updateRule(rule,{params:{...params,starts:tokens}});
     }
    }}/>;
  }
  if(code==='free_period_after_lab'){
   const val=paramEdits[rule.id]??(params.periods??1);
   return <label className="trw-inline-num-wrap">
    <input type="number" min="0" max="6" aria-label="Free periods after lab" value={val}
     onChange={e=>setParamEdits({...paramEdits,[rule.id]:e.target.value})}
     onBlur={()=>{const n=Math.max(0,Math.min(6,Number(val)||0));if(n!==Number(params.periods??1))updateRule(rule,{params:{...params,periods:n}});}}/>
    <span>{Number(val)===1?'period':'periods'}</span>
   </label>;
  }
  if(code==='max_periods_per_day'||code==='max_sections_in_labs'||code==='max_morning_labs'){
   const val=paramEdits[rule.id]??(params.max??(code==='max_periods_per_day'?5:3));
   return <input type="number" min="1" max="100" className="trw-inline-num" aria-label={rule.title||code} value={val}
    onChange={e=>setParamEdits({...paramEdits,[rule.id]:e.target.value})}
    onBlur={()=>{const n=Math.max(1,Number(val)||1);if(n!==Number(params.max))updateRule(rule,{params:{...params,max:n}});}}/>;
  }
  if(code==='lunch_shift'){
   const val=paramEdits[rule.id]??(params.max_days??1);
   return <label className="trw-inline-num-wrap">
    <input type="number" min="0" max="6" aria-label="Lunch shift max days" value={val}
     onChange={e=>setParamEdits({...paramEdits,[rule.id]:e.target.value})}
     onBlur={()=>{const n=Math.max(0,Math.min(6,Number(val)||0));if(n!==Number(params.max_days??1))updateRule(rule,{params:{...params,to_time:params.to_time||'12:00',max_days:n}});}}/>
    <span>{Number(val)===1?'day':'days'}</span>
   </label>;
  }
  if(['subject_once_per_day','no_back_to_back','avoid_gaps'].includes(code)){
   const nextWeight=(Number(rule.weight)||0)>=5?3:(Number(rule.weight)||0)>=3?1:5;
   return <button type="button" className="trw-weight-pill" title="Click to cycle preference weight" onClick={()=>updateRule(rule,{weight:nextWeight})}>Weight: {weightLevelLabel(rule.weight)}</button>;
  }
  if(code==='elective_then_lab_forbidden'){
   const count=(params.teacher_ids||[]).length||(rule.scope_ref?1:0);
   return <button type="button" className="trw-inline-btn" onClick={()=>setPage('teachers')}>{count} {count===1?'teacher':'teachers'}</button>;
  }
  if(code==='elective_sync'){
   return <span className="trw-inline-tag">Shared slot</span>;
  }
  return null;
 };

 const renderRuleRow=rule=>{
  const badge=sourceBadgeFor(rule);
  const diff=changedFromPrevious(rule);
  const code=rule.evaluator_key||rule.rule_code;
  const subTitle=rule.note||rule.description||'';
  return <div className={`trw-rule-row ${failedRunRuleNav?.ruleId===String(rule.id)?'trw-failed-highlight':''}`} data-failed-rule-id={rule.id} key={rule.id}>
   <div className="trw-rule-copy">
    <b>{code==='lunch_shift'&&rule.params?.to_time?`Lunch may move to ${rule.params.to_time}`:(rule.title||rule.rule_code)}</b>
    {subTitle&&<small>{subTitle}</small>}
    {diff&&<em className="trw-changed">{diff.label}</em>}
   </div>
   <div className="trw-rule-actions">
    {renderParamWidget(rule)}
    <span className={`trw-source ${badge.cls}`}>{badge.label}</span>
    <RuleModeSeg value={rule.mode} canIgnore={rule.can_ignore!==false} disabled={busy} ariaLabel={`Mode for ${rule.title||rule.rule_code}`} onChange={mode=>updateRule(rule,{mode})}/>
   </div>
  </div>;
 };

 const quickFill=[
  ['Whole days',()=>setDraft({...draft,matrix:Object.fromEntries(DAYS.map((_,d)=>[d+1,Object.fromEntries(PERIODS.map((_,p)=>[p+1,p+1!==4]))]))})],
  ['Not 8:40',()=>setDraft({...draft,matrix:Object.fromEntries(DAYS.map((_,d)=>[d+1,Object.fromEntries(PERIODS.map((_,p)=>[p+1,p+1!==4&&p!==0]))]))})],
  ['Mornings',()=>setDraft({...draft,matrix:Object.fromEntries(DAYS.map((_,d)=>[d+1,Object.fromEntries(PERIODS.map((_,p)=>[p+1,p<3]))]))})],
  ['Afternoons',()=>setDraft({...draft,matrix:Object.fromEntries(DAYS.map((_,d)=>[d+1,Object.fromEntries(PERIODS.map((_,p)=>[p+1,p>3]))]))})],
  ['Clear',()=>setDraft({...draft,matrix:Object.fromEntries(DAYS.map((_,d)=>[d+1,Object.fromEntries(PERIODS.map((_,p)=>[p+1,false]))]))})]
 ];

 const header=<header className="trw-header">
  <div>
   <div className="trw-eyebrow">ACADEMIC COORDINATOR · RULES & PREFERENCES</div>
   <h1>{page==='teachers'?'Teacher rules':page==='requests'?'Faculty requests':'Rules and checks'}</h1>
   <p>{department?.name||'Choose a department'} · {academicYear} · Year {ROMAN[year]||year}, Semester {semester}.</p>
  </div>
  <div className="trw-context">
   <select aria-label="Department" value={departmentId} onChange={e=>setDepartmentId(e.target.value)}>
    {departments.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
   </select>
   <input aria-label="Academic year" value={academicYear} onChange={e=>setAcademicYear(e.target.value)}/>
   <select aria-label="Year" value={year} onChange={e=>setYear(Number(e.target.value))}>
    {[1,2,3,4].map(v=><option key={v} value={v}>Year {ROMAN[v]}</option>)}
   </select>
   <select aria-label="Semester" value={semester} onChange={e=>setSemester(Number(e.target.value))}>
    {Array.from({length:8},(_,i)=><option key={i+1} value={i+1}>Sem {i+1}</option>)}
   </select>
  </div>
 </header>;

 return <main className="trw">
  <div className="trw-tabs">
   <button className={page==='teachers'?'active':''} onClick={()=>setPage('teachers')}>Teacher rules</button>
   <button className={page==='rules'?'active':''} onClick={()=>setPage('rules')}>Rules and checks</button>
   <button className={page==='requests'?'active':''} onClick={()=>setPage('requests')}>Faculty requests{requests.filter(r=>r.status==='pending').length?` (${requests.filter(r=>r.status==='pending').length})`:''}</button>
  </div>
  {header}
  {error&&<div className="trw-alert error"><AlertCircle size={17}/>{error}</div>}
  {notice&&<div className="trw-alert success"><Check size={17}/>{notice}<button onClick={()=>setNotice('')}>Dismiss</button></div>}
  {failedRunRuleNav&&<div className="trw-alert success"><span>Opened the rule connected to failed run {String(failedRunRuleNav.runId||'').slice(0,6)}.</span><button type="button" className="trw-button outline sm" onClick={()=>{sessionStorage.removeItem('gvpcew_failed_run_rule_nav');setFailedRunRuleNav(null);onNavigate?.('Generate Timetable');}}>Back to generation</button></div>}

  {page==='requests'?<section className="trw-panel">
   <div style={{padding:'16px 18px',borderBottom:'1px solid var(--trw-line)'}}><h2 style={{margin:0,fontSize:18}}>Faculty schedule & rule requests</h2></div>
   {requests.length?requests.map(r=><div className="trw-rule-row" key={r.id}>
    <div className="trw-rule-copy"><b>{r.teacher||'Faculty'} · {r.kind||r.request_source}</b><small>{r.details||'No details'}</small></div>
    <div className="trw-rule-actions">
     <span className={`trw-chip ${r.status==='approved'?'strict':r.status==='rejected'?'ignored':'preferred'}`}>{r.status}</span>
     {r.status==='pending'&&<>
      <button className="trw-button primary" disabled={busy} onClick={()=>reviewRequest(r.id,'approved')}>Approve</button>
      <button className="trw-button outline" disabled={busy} onClick={()=>reviewRequest(r.id,'rejected')}>Reject</button>
     </>}
    </div>
   </div>):<p className="trw-empty">No faculty timetable requests submitted for this department.</p>}
  </section>:page==='teachers'?<>
   <div className="trw-toolbar">
    <label className="trw-search"><Search size={17}/><input placeholder="Search faculty" value={query} onChange={e=>setQuery(e.target.value)}/></label>
    <div className="trw-toolbar-actions">
     <button className="trw-button outline" onClick={()=>setCopySource({department_id:departmentId,academic_year:academicYear,year_of_study:year,semester:previousSemester})}><Copy size={16}/>Copy rules from another semester or department</button>
     <button className="trw-button primary" onClick={()=>{setNewRule({rule_code:definitions.find(d=>d.scope_type==='teacher')?.code||'',scope_type:'teacher',mode:'strict',params:{}});setSelectedTeachers([]);setShowAdd(true);}}><Users size={16}/>Add a rule to several teachers</button>
    </div>
   </div>
   <section className="trw-panel">
    <div className="trw-table-head"><span>Teacher</span><span>When they can teach</span><span>First-hour limits</span><span>Other rules</span><span>Load</span></div>
    {visibleFaculty.map(person=>{
     const id=String(person.id),row=availability.find(item=>String(item.faculty_id)===id),mode=availabilityModeOf(row),own=teacherRules.filter(rule=>String(rule.scope_ref)===id),isOpen=expanded===id;
     return <React.Fragment key={id}>
      <div className={`trw-row ${isOpen?'selected':''}`}>
       <div><b>{person.full_name||person.name}</b><small>{person.short_form||person.department||'Faculty'}</small></div>
       <div><button className="trw-selectlike" onClick={()=>isOpen?setExpanded(''):openTeacher(person)}>{AVAILABILITY.find(item=>item[0]===mode)?.[1]||'Anytime'} <ChevronDown size={14}/></button>{row?.availability&&!row?.day_period_matrix&&<small className="trw-legacy">Migrated from: {typeof row.availability==='string'?row.availability:JSON.stringify(row.availability)}</small>}</div>
       <div className="trw-first-hour-control"><input type="number" min="0" max="7" step="1" placeholder="–" aria-label={`First-hour classes per week for ${person.full_name||person.name}`} value={firstHourDrafts[id]??''} disabled={busy} onChange={event=>setFirstHourDrafts(current=>({...current,[id]:event.target.value}))} onBlur={event=>saveFirstHourLimit(person,event.target.value)} onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}/><span>of 7</span></div>
       <div className="trw-chips">{own.length?own.slice(0,3).map(rule=><span key={rule.id} className={`trw-chip ${rule.mode}`}>{rule.title||rule.rule_code}</span>):<span className="muted">No other rules</span>}</div>
       <div><b>{workload.find(item=>String(item.facultyId)===id)?.assigned||0} assigned</b><small>{workload.find(item=>String(item.facultyId)===id)?.free||0} slots free</small></div>
      </div>
      {isOpen&&draft&&<div className="trw-editor">
       <div className="trw-edit-column">
        <h3>When can {draft.teacher.full_name||draft.teacher.name} teach?</h3>
        <select value={draft.mode} onChange={e=>setDraft({...draft,mode:e.target.value})}>{AVAILABILITY.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>
        <label>Availability rule mode<select value={draft.availabilityRuleMode} onChange={e=>setDraft({...draft,availabilityRuleMode:e.target.value})}><option value="strict">Strict</option><option value="preferred">Preferred</option></select></label>
        <label>First-hour classes allowed per week<input type="number" min="0" max="7" value={draft.firstPeriodLimit} onChange={e=>setDraft({...draft,firstPeriodLimit:Number(e.target.value)})}/></label>
        <p className="trw-note">This limits classes in Period 1 only. The teacher’s classes can use any other available period.</p>
        <label>Maximum periods per week<input type="number" min="1" max="42" value={draft.maxPerWeek} onChange={e=>setDraft({...draft,maxPerWeek:Number(e.target.value)})}/></label>
        <p className="trw-note">Availability is strict by default. Add a preferred or ignored mode on Rules and checks.</p>
        {draft.legacy&&<p className="trw-legacy">Understood from old note: {understood(draft.mode,draft.matrix,draft.legacy)}</p>}
        <button className="trw-button primary" disabled={busy} onClick={saveTeacher}><Save size={16}/>Save</button>
       </div>
       <div className="trw-grid-wrap">
        <div className="trw-grid-title"><h3>Custom days and times</h3><span>Click a cell to allow or block it. Lunch is unavailable.</span></div>
        <div className="trw-grid"><span></span>{PERIODS.map(p=><b key={p}>{p}</b>)}{DAYS.map((day,d)=><React.Fragment key={day}><b>{day}</b>{PERIODS.map((p,index)=>{const period=index+1,lunch=period===4;return <button type="button" key={period} disabled={lunch} aria-label={`${day} ${p}${lunch?' lunch':''}`} className={`${lunch?'lunch':(draft.mode==='busy_at_these_times'?!draft.matrix[d+1]?.[period]:draft.matrix[d+1]?.[period])?'allowed':'blocked'}`} onClick={()=>setDraft({...draft,matrix:{...draft.matrix,[d+1]:{...draft.matrix[d+1],[period]:!draft.matrix[d+1]?.[period]}}})}>{lunch?'Lunch':draft.matrix[d+1]?.[period]?'✓':'·'}</button>;})}</React.Fragment>)}</div>
        <div className="trw-quick">Quick fill:{quickFill.map(([label,action])=><button key={label} onClick={action}>{label}</button>)}</div>
        <p className="trw-understood">Understood: {understood(draft.mode,draft.matrix,draft.legacy)}</p>
       </div>
       <div className="trw-edit-column trw-rule-column">
        <h3>Teacher rules</h3>
        {draft.rules.map(rule=><div className="trw-mini-rule" key={rule.id}><span>{rule.title||rule.rule_code}</span><select value={rule.mode} onChange={e=>updateRule(rule,{mode:e.target.value})}>{MODES.map(mode=><option key={mode} value={mode}>{labelMode(mode)}</option>)}</select></div>)}
        <button className="trw-button outline" onClick={()=>{setNewRule({rule_code:definitions.find(d=>d.scope_type==='teacher')?.code||'',scope_type:'teacher',mode:'strict',params:{}});setSelectedTeachers([id]);setShowAdd(true);}}><Plus size={15}/>Add a rule</button>
       </div>
      </div>}
     </React.Fragment>;
    })}
   </section>
  </>:<>
   <div className="trw-rule-layout">
    <div className="trw-rule-main">
     <section className="trw-group">
      <div className="trw-group-heading"><h2>Always enforced</h2><span>cannot be switched off</span></div>
      <div className="trw-always">{alwaysDefs.map(def=><span key={def.code}>{def.description?def.description.replace(/\.$/,''):def.title}</span>)}</div>
     </section>

     {[
      ['College-wide','shared by all departments',rulesByGroup.college,'college'],
      ['Department',department?.name||'Selected department',rulesByGroup.department,'department'],
      ['This semester',`Year ${ROMAN[year]||year}, Sem ${semester}`,rulesByGroup.semester,'semester']
     ].map(([heading,rightNote,items,scopeKey])=><section className="trw-group" key={heading}>
      <div className="trw-group-heading"><h2>{heading}</h2><span>{rightNote}</span></div>
      <div className="trw-panel trw-rule-list">
       {items.map(renderRuleRow)}
       {!items.length&&<p className="trw-empty">No saved rules for this scope yet.</p>}
       <button className="trw-add-link" onClick={()=>{setNewRule({rule_code:'',scope_type:scopeKey,mode:'strict',params:{}});setShowAdd(true);}}><Plus size={16}/>Add a rule</button>
      </div>
     </section>)}

     <section className="trw-group">
      <div className="trw-group-heading"><h2>Special periods</h2><span>library, counselling and similar, set per year</span></div>
      <div className="trw-panel">
       <div className="trw-special-table-wrap">
        <table className="trw-special-table">
         <thead>
          <tr><th>PERIOD</th><th>APPLIES TO</th><th>PER WEEK</th><th>TEACHER</th><th>WHERE IT CAN GO</th><th>MODE</th></tr>
         </thead>
         <tbody>
          {specials.map(item=><tr key={item.id}>
           <td><button type="button" className="trw-special-link" onClick={()=>setSpecialDraft({...item,section_text:(item.section_names||[]).join(', ')})}>{item.name}</button></td>
           <td>{item.year_of_study?`Year ${ROMAN[item.year_of_study]||item.year_of_study}`:'All years'}</td>
           <td>
            <input type="number" min="1" max="12" className="trw-inline-num" aria-label={`Periods per week for ${item.name}`}
             defaultValue={item.periods_per_week}
             onBlur={e=>{const n=Math.max(1,Math.min(12,Number(e.target.value)||1));if(n!==Number(item.periods_per_week))updateSpecialInline(item,{periods_per_week:n});}}/>
           </td>
           <td>{teacherSourceLabel(item,faculty)}</td>
           <td>{placementText(item)}</td>
           <td>
            <RuleModeSeg value={item.mode} disabled={busy} ariaLabel={`Mode for ${item.name}`} onChange={mode=>updateSpecialInline(item,{mode})}/>
           </td>
          </tr>)}
          {!specials.length&&<tr><td colSpan={6} className="trw-empty">No special periods configured for this context yet.</td></tr>}
         </tbody>
        </table>
       </div>
       <div className="trw-special-footer">
        <button type="button" className="trw-button outline sm" onClick={()=>setSpecialDraft({name:'',year_of_study:year,section_text:'',periods_per_week:1,teacher_id:'',teacher_source:'none',placement_days:[],placement:'any',same_time:false,counts_toward_total:true,mode:'strict',weight:0})}><Plus size={14}/>Add a special period</button>
        <span>Sports, mentoring, club hour. Counts toward {weeklyTotalPeriods} weekly periods.</span>
       </div>
      </div>
     </section>

     <section className="trw-panel trw-teacher-bar">
      <div><strong>Teacher-specific rules:</strong> {teacherSpecificCount} {teacherSpecificCount===1?'teacher has':'teachers have'} their own rules (first hour, finish by, fixed slots).</div>
      <button type="button" className="trw-link-btn" onClick={()=>setPage('teachers')}>Open Teacher rules</button>
     </section>
    </div>

    <div className="trw-summary">
     <section className="trw-panel">
      <h2>Summary</h2>
      <p><span>Always enforced</span><b>{alwaysDefs.length}</b></p>
      <p><span>Strict rules</span><b className="strict-num">{rules.filter(r=>r.mode==='strict').length}</b></p>
      <p><span>Preferred rules</span><b className="preferred-num">{rules.filter(r=>r.mode==='preferred').length}</b></p>
      <p><span>Ignored rules</span><b>{rules.filter(r=>r.mode==='ignored').length}</b></p>
      <p><span>Teacher-specific</span><b>{teacherSpecificCount} {teacherSpecificCount===1?'teacher':'teachers'}</b></p>
      <hr/>
      <h3>Changed since Semester {previousSemester}</h3>
      {summaryChanges.length?summaryChanges.map((text,idx)=><small key={idx}>{text}</small>):<small>No changes recorded from Semester {previousSemester}.</small>}
     </section>
     <section className="trw-panel trw-help">
      <h3>If rules cannot all hold</h3>
      <p>You will see which rules clash and what each fix costs. Nothing is relaxed unless you accept it.</p>
     </section>
    </div>
   </div>

   {onNavigate&&<footer className="trw-footer">
    <button type="button" className="trw-button outline" onClick={()=>onNavigate('Rooms and Labs')}>Back</button>
    <button type="button" className="trw-button primary" onClick={()=>onNavigate('Generate Timetable')}>Next: Pre-check and generate</button>
   </footer>}
  </>}

  {showAdd&&<div className="trw-modal-backdrop" role="presentation"><section className="trw-modal" role="dialog" aria-modal="true" aria-labelledby="trw-modal-title"><h2 id="trw-modal-title">Add a timetable rule</h2><label>Rule<select value={newRule.rule_code} onChange={e=>{setNewRule({...newRule,rule_code:e.target.value,params:{}});}}><option value="">Choose a rule</option>{definitions.filter(def=>def.scope_type!=='always').map(def=><option key={def.code} value={def.code}>{def.title}</option>)}</select></label><label>Mode<select value={newRule.mode} onChange={e=>setNewRule({...newRule,mode:e.target.value})}>{MODES.map(mode=><option key={mode} value={mode}>{labelMode(mode)}</option>)}</select></label><label>Parameters (JSON)<textarea value={JSON.stringify(newRule.params,null,2)} onChange={e=>{try{setNewRule({...newRule,params:JSON.parse(e.target.value)});}catch{}}}/></label>{page==='teachers'&&<label>Teachers<select multiple value={selectedTeachers} onChange={e=>setSelectedTeachers([...e.target.selectedOptions].map(option=>option.value))}>{faculty.map(item=><option key={item.id} value={item.id}>{item.full_name||item.name}</option>)}</select></label>}<div className="trw-modal-actions"><button className="trw-button outline" onClick={()=>setShowAdd(false)}>Cancel</button><button className="trw-button primary" disabled={busy||!newRule.rule_code} onClick={()=>page==='teachers'?saveBulk():addRule(newRule)}><Save size={15}/>Save rule</button></div></section></div>}
  {specialDraft&&<div className="trw-modal-backdrop"><section className="trw-modal" role="dialog" aria-modal="true"><h2>{specialDraft.id?'Edit':'Add'} special period</h2><label>Name<input value={specialDraft.name||''} onChange={e=>setSpecialDraft({...specialDraft,name:e.target.value})}/></label><div className="trw-form-grid"><label>Applies to<select value={specialDraft.year_of_study==null?'':String(specialDraft.year_of_study)} onChange={e=>setSpecialDraft({...specialDraft,year_of_study:e.target.value===''?null:Number(e.target.value)})}><option value="">All years</option>{[1,2,3,4].map(value=><option key={value} value={value}>Year {ROMAN[value]}</option>)}</select></label><label>Periods per week<input type="number" min="1" max="12" value={specialDraft.periods_per_week||1} onChange={e=>setSpecialDraft({...specialDraft,periods_per_week:Number(e.target.value)})}/></label></div><label>Sections (comma separated, blank means all)<input value={specialDraft.section_text??(specialDraft.section_names||[]).join(', ')} onChange={e=>setSpecialDraft({...specialDraft,section_text:e.target.value})}/></label><label>Teacher source<select value={specialDraft.teacher_source||'selected'} onChange={e=>setSpecialDraft({...specialDraft,teacher_source:e.target.value,teacher_id:e.target.value==='none'?'':specialDraft.teacher_id})}><option value="none">None</option><option value="class_counsellor">Class counsellor</option><option value="hod_sheet">From HOD sheet</option><option value="selected">Select faculty</option></select></label>{specialDraft.teacher_source!=='none'&&<label>Faculty member<select value={specialDraft.teacher_id||''} onChange={e=>setSpecialDraft({...specialDraft,teacher_id:e.target.value})}><option value="">Choose a faculty member</option>{faculty.filter(person=>specialDraft.teacher_source!=='hod_sheet'||workload.some(item=>String(item.facultyId)===String(person.id)&&item.assigned>0)).map(person=><option key={person.id} value={person.id}>{person.full_name||person.name}</option>)}</select></label>}<div className="trw-form-grid"><label>Where it can go<select value={specialDraft.placement||'any'} onChange={e=>setSpecialDraft({...specialDraft,placement:e.target.value})}><option value="any">Any, last period preferred</option><option value="not at 8:40">Not at 8:40</option><option value="only last period">Only last period (1:40)</option><option value="only certain days">Only certain days</option></select></label><label>Mode<select value={specialDraft.mode||'strict'} onChange={e=>setSpecialDraft({...specialDraft,mode:e.target.value})}>{MODES.map(mode=><option key={mode} value={mode}>{labelMode(mode)}</option>)}</select></label></div>{specialDraft.placement==='only certain days'&&<div className="trw-day-picks">{DAYS.map((day,index)=><label key={day}><input type="checkbox" checked={(specialDraft.placement_days||[]).includes(index+1)} onChange={e=>setSpecialDraft({...specialDraft,placement_days:e.target.checked?[...(specialDraft.placement_days||[]),index+1]:(specialDraft.placement_days||[]).filter(value=>value!==index+1)})}/>{day}</label>)}</div>}<label className="trw-checkbox"><input type="checkbox" checked={Boolean(specialDraft.same_time)} onChange={e=>setSpecialDraft({...specialDraft,same_time:e.target.checked})}/>Same time for all sections</label><label className="trw-checkbox"><input type="checkbox" checked={specialDraft.counts_toward_total!==false} onChange={e=>setSpecialDraft({...specialDraft,counts_toward_total:e.target.checked})}/>Counts toward {weeklyTotalPeriods} weekly periods</label><div className="trw-modal-actions">{specialDraft.id&&<button type="button" className="trw-button outline" style={{marginRight:'auto',color:'#a12e1d',borderColor:'#e6b8b1'}} disabled={busy} onClick={async()=>{setBusy(true);try{await api.delete(`/timetable/special-periods/${specialDraft.id}`);setSpecialDraft(null);await loadContext();setNotice('Special period removed.');}catch(e){setError(errText(e));}finally{setBusy(false);}}}><Trash2 size={15}/>Delete</button>}<button className="trw-button outline" onClick={()=>setSpecialDraft(null)}>Cancel</button><button className="trw-button primary" disabled={busy} onClick={saveSpecial}><Save size={15}/>Save period</button></div></section></div>}
  {copySource&&<div className="trw-modal-backdrop"><section className="trw-modal" role="dialog" aria-modal="true"><h2>Copy rules from another context</h2><label>Source department<select value={copySource.department_id||''} onChange={e=>setCopySource({...copySource,department_id:e.target.value||null})}><option value="">College-wide</option>{departments.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label><div className="trw-form-grid"><label>Academic year<input value={copySource.academic_year} onChange={e=>setCopySource({...copySource,academic_year:e.target.value})}/></label><label>Year<select value={copySource.year_of_study} onChange={e=>setCopySource({...copySource,year_of_study:Number(e.target.value)})}>{[1,2,3,4].map(value=><option key={value} value={value}>Year {value}</option>)}</select></label></div><label>Semester<select value={copySource.semester} onChange={e=>setCopySource({...copySource,semester:Number(e.target.value)})}>{Array.from({length:8},(_,i)=><option key={i+1} value={i+1}>Semester {i+1}</option>)}</select></label><div className="trw-modal-actions"><button className="trw-button outline" onClick={()=>setCopySource(null)}>Cancel</button><button className="trw-button primary" onClick={copyRules}><Copy size={15}/>Copy rules</button></div></section></div>}
 </main>;
}
