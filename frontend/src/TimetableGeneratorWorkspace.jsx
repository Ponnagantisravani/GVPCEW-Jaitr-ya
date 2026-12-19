import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {AlertCircle,ArrowRight,CheckCircle2,ChevronDown,Copy,Download,ExternalLink,FileUp,Layers,Play,Printer,RefreshCw,Settings,ShieldCheck,Square} from 'lucide-react';
import {api} from './api.js';
import './timetable-generator.css';
import {TimetableScopePicker} from './TimetableScopePicker.jsx';
import {timetableScope} from './timetable-scope.js';
import {RuleModeSeg} from './TimetableRulesWorkspace.jsx';

const DAY_NAMES={1:'Mon',2:'Tue',3:'Wed',4:'Thu',5:'Fri',6:'Sat'};
const ROMAN=['','I','II','III','IV'];
const ACTIVE_RUN_KEY='gvpcew_active_timetable_run';
const errMsg=e=>e?.response?.data?.message||e?.message||'Action failed. Please check inputs and retry.';

export function FailedRunCard({run,onRuleMode=async()=>{},onRunAgain=()=>{},onBestEffort=()=>{},onNavigate=()=>{},onRoomPlan=()=>{}}){
 const diagnosis=run.failureDiagnosis||{},[showUnplaced,setShowUnplaced]=useState(false),[saveDefault,setSaveDefault]=useState(false),[costs,setCosts]=useState({}),[selectedModes,setSelectedModes]=useState({}),[copyNotice,setCopyNotice]=useState(''),[relaxation,setRelaxation]=useState(diagnosis.relaxation||null),[diagnosisBusy,setDiagnosisBusy]=useState(false),[actionBusy,setActionBusy]=useState(false),[actionError,setActionError]=useState('');
 useEffect(()=>{let alive=true;if(run.solverFailure){const rows=(run.conflictingRules||[]).map(rule=>({...rule,kind:'rule',title:rule.label,classesFreed:Number(rule.placesIfPreferred)||0,ignoredFreed:Number(rule.placesIfIgnored)||0,detail:rule.message,suggested:Boolean(rule.suggested)}));setRelaxation({tested:Number(run.diagnosis?.testedStrictRules)||0,productive:rows.length,timedOut:Number(run.diagnosis?.timedOut)||0,ruleCauses:rows,diagnosisMs:Number(run.diagnosis?.diagnosisTimeMs)||0});setDiagnosisBusy(false);return()=>{alive=false;};}setDiagnosisBusy(true);api.post(`/timetable/runs/${run.id}/diagnose-relaxations`).then(({data})=>{if(alive)setRelaxation(data);}).catch(()=>{}).finally(()=>{if(alive)setDiagnosisBusy(false);});return()=>{alive=false;};},[run.id,run.solverFailure]);
 const rules=relaxation?.ruleCauses?.length?relaxation.ruleCauses:(diagnosis.ruleCauses||[]),data=diagnosis.dataCauses||[],n=Number(diagnosis.unplacedCount)||((run.violations||[]).length);
 const ruleCount=rules.length,dataCount=data.length;
 const subjects=diagnosis.unplacedBySubject?.length?diagnosis.unplacedBySubject:(run.notPlacedGrouped||diagnosis.notPlacedGrouped||[]).map(group=>({subject:group.label||group.causeId,code:'',count:Number(group.count)||group.classes?.length||0,sections:[...new Set((group.classes||[]).flatMap(item=>item.sections||[]))]}));
 const technical=[`Run ${run.id}: ${run.status}`,`Unplaced classes: ${n}`,`Solver stages: ${(run.solverStages||[]).map(stage=>`${stage.stage} ${stage.elapsedMs}ms`).join(' -> ')}`,`Rule causes: ${rules.map(item=>item.title||item.label||item.rule_code).join('; ')||'None confirmed'}`,`Data / unresolved causes: ${data.map(item=>`${item.title}: ${item.detail}`).join('; ')||'None'}`,`Unplaced by subject: ${subjects.map(item=>`${item.subject}${item.code?` (${item.code})`:''}: ${item.count} in ${(item.sections||[]).join(', ')}`).join('; ')}`,`Technical solver responses: ${(run.violations||[]).map(item=>JSON.stringify(item)).join('\n')}`].join('\n');
 const copy=async()=>{try{await navigator.clipboard.writeText(technical);setCopyNotice('Copied');setTimeout(()=>setCopyNotice(''),1800);}catch{setCopyNotice('Clipboard unavailable');}};
 const modeChanged=async(rule,mode)=>{
  const id=String(rule.id||rule.ruleId||'');if(!id)return;
  setActionBusy(true);setActionError('');try{await onRuleMode(id,mode,saveDefault);setSelectedModes(current=>({...current,[id]:mode}));}catch(error){setActionError(errMsg(error));}finally{setActionBusy(false);}
 };
 const runAgain=async()=>{setActionBusy(true);setActionError('');try{await onRunAgain();}catch(error){setActionError(errMsg(error));}finally{setActionBusy(false);}};
 const bestEffort=async()=>{setActionBusy(true);setActionError('');try{await onBestEffort();}catch(error){setActionError(errMsg(error));}finally{setActionBusy(false);}};
 return <section className="tgen-failed-card" aria-label="Failed timetable run">
  <header className="tgen-failed-head"><div><h2>Could not finish: {n} {n===1?'class has':'classes have'} no place</h2><p>{ruleCount} {ruleCount===1?'rule':'rules'} and {dataCount} {dataCount===1?'data problem':'data problems'} are the cause. Pick what may give way, then run again.</p></div><span className="tgen-failed-chip">Run {run.runNumber||String(run.id).slice(0,6)} · stopped</span></header>
  <div className="tgen-failed-causes">
   {rules.map((rule,index)=>{const id=String(rule.id||rule.ruleId||index),mode=selectedModes[id]||run.ruleModes?.find(item=>item.id===id)?.mode||rule.mode||'strict',trial=relaxation?.trials?.find(item=>item.id===id),cost=costs[id],costLabel=run.runOverrides?.some(item=>item.ruleId===id)?'Relaxed for this run':trial?`Preferred: places ${trial.classesFreed||0} more${trial.ignoredFreed&&trial.ignoredFreed!==trial.classesFreed?` · Ignored: places ${trial.ignoredFreed} more`:''}`:cost?.loading?'Measuring preferred mode…':'Suggested relaxation';return <article className="tgen-failed-row" key={id}>
    <div className="tgen-failed-copy"><button type="button" className="tgen-failed-rule-link" onClick={()=>{sessionStorage.setItem('gvpcew_failed_run_rule_nav',JSON.stringify({ruleId:id,runId:run.id,departmentId:rule.departmentId||run.scope?.departmentId,academicYear:rule.academicYear||run.scope?.academic_year,year:rule.year||run.scope?.years?.[0],semester:rule.semester||run.scope?.semester}));onNavigate?.('Rules and checks');}}>{rule.title||rule.label||rule.rule_code||'Timetable rule'} <ExternalLink size={13}/></button>{rule.suggested&&<span className="tgen-failed-suggested">Suggested</span>}<small>{rule.detail||`Preferred frees ${Number(trial?.classesFreed)||0} classes`}{rule.sections?.length?` Affected sections: ${rule.sections.join(', ')}.`:''}</small></div>
    <div className="tgen-failed-rule-control"><small className="tgen-failed-cost">{costLabel}</small><RuleModeSeg value={mode} canIgnore={rule.can_ignore!==false} disabled={actionBusy} ariaLabel={`Mode for ${rule.title||rule.rule_code}`} onChange={value=>modeChanged(rule,value).catch(()=>{})}/></div>
   </article>;})}
   {diagnosisBusy&&<p className="tgen-failed-diagnosis-time">Testing Strict rules one at a time…</p>}
   {!diagnosisBusy&&relaxation?.tested>0&&<p className="tgen-failed-diagnosis-time">The solver tested {relaxation.tested} Strict rules one at a time. Only these {relaxation.productive||0} free any classes{relaxation.timedOut?`; ${relaxation.timedOut} short solves timed out, so their effect is unknown`:''}. Hard rules are never offered.</p>}
   {!diagnosisBusy&&!rules.length&&<p className="tgen-failed-diagnosis-time">{relaxation?.timedOut?'Some Strict rules could not be measured before the short-solve limit; the solver cannot conclude that no rule change helps. Review the data problems and try diagnosis again.':relaxation?.tested?'No rule change fixes this; it is a data or room problem.':'No relaxable rule was identified. Review the data problems below.'}</p>}
   {data.map(item=><article className="tgen-failed-row" key={item.id}><div className="tgen-failed-copy"><strong>{item.title}</strong><small>{item.detail}{item.affectedCount?` Blocks ${item.affectedCount} classes.`:''}</small></div><div className="tgen-failed-action">{item.action==='room_plan'?<button type="button" className="tgen-btn" onClick={()=>onRoomPlan(item.suggestedRoomPlan||'all_assigned_rooms')}>Open room plan</button>:item.action==='rooms_labs'?<button type="button" className="tgen-btn" onClick={()=>onNavigate?.('Rooms and Labs')}>Open Rooms and Labs</button>:item.action==='rules_checks'?<button type="button" className="tgen-btn" onClick={()=>onNavigate?.('Rules and checks')}>Open Rules and checks</button>:<button type="button" className="tgen-btn" onClick={()=>onNavigate?.('HOD Assignment Sheets')}>Open HOD sheet</button>}</div></article>)}
  </div>
  <footer className="tgen-failed-footer"><div className="tgen-failed-options"><span className="tgen-failed-run-only">Changes apply to this run only</span><label><input type="checkbox" checked={saveDefault} onChange={event=>setSaveDefault(event.target.checked)}/> Save as default</label><button type="button" className="tgen-failed-link" onClick={()=>setShowUnplaced(open=>!open)}>Show {n} unplaced classes <ChevronDown size={14} className={showUnplaced?'open':''}/></button><button type="button" className="tgen-failed-link" onClick={copy}><Copy size={14}/>{copyNotice||'Copy details'}</button></div><div className="tgen-failed-buttons"><button type="button" className="tgen-btn" disabled={actionBusy||!(run.bestDraftId||run.id)} onClick={bestEffort}>Best effort instead</button><button type="button" className="tgen-btn primary" disabled={actionBusy} onClick={runAgain}>Run again</button></div></footer>
  {actionError&&<p role="alert" className="tgen-failed-diagnosis-time">{actionError}</p>}
  {showUnplaced&&<div className="tgen-failed-unplaced">{subjects.map(item=><div key={`${item.code}:${item.subject}`}><strong>{item.subject}{item.code?` (${item.code})`:''}</strong><span>{item.count} class{item.count===1?'':'es'} · {(item.sections||[]).join(', ')||'Section unavailable'}</span></div>)}</div>}
  <small className="tgen-failed-diagnosis-time">Cause diagnosis took {Number(diagnosis.diagnosisMs)||0} ms. Solver stages took {(Number(run.elapsedMs)||0)/1000}s.</small>
 </section>;
}

function formatPeriodTimes(yearSetting={}){
 const first=String(yearSetting.firstPeriodStart||'08:40'),len=Number(yearSetting.periodLength)||50,count=Number(yearSetting.periodsPerDay)||6,lunchAfter=Number(yearSetting.lunchAfter)||3,lunchDur=Number(yearSetting.lunchDuration)||50;
 const [h,m]=first.split(':').map(Number),base=h*60+m;
 const out=[];
 for(let p=1;p<=count;p++){
  const start=base+(p-1)*len+(p>lunchAfter?lunchDur:0),end=start+len;
  const fmt=min=>`${String(Math.floor(min/60)).padStart(2,'0')}:${String(min%60).padStart(2,'0')}`;
  out.push({period:p,label:`P${p}`,time:`${fmt(start)}–${fmt(end)}`});
  if(p===lunchAfter)out.push({period:'LUNCH',label:'Lunch',time:`${fmt(end)}–${fmt(end+lunchDur)}`,isLunch:true});
 }
 return out;
}

export function TimetableGeneratorWorkspace({initialView='generate',onNavigate}){
 const [view,setView]=useState(initialView); // 'generate' | 'review'
 const [reviewTab,setReviewTab]=useState('matrix'); // 'matrix' | 'rooms' | 'publish'
 const [departments,setDepartments]=useState([]),[departmentId,setDepartmentId]=useState('');
 const [academicYear,setAcademicYear]=useState('2026-2027'),[term,setTerm]=useState('');
 const [contextData,setContextData]=useState({sections:[],batches:[],activeSemesters:{},availableAcademicYears:[],settings:[],roomPoolSettings:{room_count_rule:'all_assigned_rooms'},rooms:[]});
 const [selectedSectionIds,setSelectedSectionIds]=useState([]);
 const {years:selectedYears,sectionIds:scopeSectionIds}=useMemo(()=>timetableScope(contextData.sections||[],selectedSectionIds),[contextData.sections,selectedSectionIds]);
 const precheckRequest=useRef(null);
 const contextRequest=useRef(0),previousContext=useRef(null);
 const effectiveTerm=term||contextData.term||'odd';
 const effectiveSemester=useMemo(()=>{
  const y0=selectedYears[0]||contextData.batches?.[0]?.yearOfStudy||1;
  return (Number(y0)-1)*2+(effectiveTerm==='even'?2:1);
 },[selectedYears,contextData.batches,effectiveTerm]);
 const [timeBudget,setTimeBudget]=useState(20),[startFromPublished,setStartFromPublished]=useState(false);
 const [roomCountOverride,setRoomCountOverride]=useState('');

 const [showGridSettings,setShowGridSettings]=useState(false);
 const [gridDraft,setGridDraft]=useState({year:2,days:[1,2,3,4,5,6],periodsPerDay:6,lunchAfter:3,firstPeriodStart:'08:40',periodLength:50,lunchDuration:50,labBlockPeriods:3,excludedSlots:[]});

 const [precheck,setPrecheck]=useState(null),[precheckBusy,setPrecheckBusy]=useState(false);
 const [runs,setRuns]=useState([]),[activeRunId,setActiveRunId]=useState(()=>sessionStorage.getItem(ACTIVE_RUN_KEY)||'');
 const [activeRun,setActiveRun]=useState(null);

 const [draftState,setDraftState]=useState(null); // { id, runId, revision, draft, input, scope, checkerReport }
 const [gridMode,setGridMode]=useState('section'); // 'section' | 'faculty'
 const [focusId,setFocusId]=useState('');
 const [dragTaskKey,setDragTaskKey]=useState('');

 const [roomGrid,setRoomGrid]=useState(null);
 const [halfDayCells,setHalfDayCells]=useState({});
 const [labBlockRooms,setLabBlockRooms]=useState({});

 const [versions,setVersions]=useState([]);
 const [signedDocDraft,setSignedDocDraft]=useState(null);

 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[warnBanner,setWarnBanner]=useState('');

 useEffect(()=>{setView(initialView);},[initialView]);

 const loadDepartments=useCallback(async()=>{
  try{
   const {data}=await api.get('/faculty',{params:{active:true}});
   const depts=data.departments||[];
   setDepartments(depts);
   setDepartmentId(cur=>cur||String(depts[0]?.id||''));
  }catch(e){setError(errMsg(e));}
 },[]);
 useEffect(()=>{loadDepartments();},[loadDepartments]);

 const loadContext=useCallback(async()=>{
  if(!departmentId)return;
  const request=++contextRequest.current;
  try{
   const [ctxSettled,runsSettled,verSettled]=await Promise.allSettled([
    api.get('/timetable/generator-context',{params:{departmentId,academicYear,...(term?{term}:{})}}),
    api.get('/timetable/runs',{params:{departmentId,academicYear}}),
    api.get('/timetable/versions',{params:{departmentId,academicYear}})
   ]);
   if(request!==contextRequest.current)return;
   if(ctxSettled.status!=='fulfilled'){
    setError(errMsg(ctxSettled.reason));
    return;
   }
   const ctx=ctxSettled.value.data;
   setRoomCountOverride('');
   if(!term&&ctx.term)setTerm(ctx.term);
   const previous=previousContext.current;
   setContextData(ctx);
   const availYears=[...new Set((ctx.sections||[]).map(s=>Number(s.year_number)))].sort((a,b)=>a-b);
   setSelectedSectionIds(current=>{
    if(previous?.departmentId===departmentId&&previous.academicYear===academicYear){
     const keys=new Set(previous.sections.filter(section=>current.includes(String(section.id))).map(section=>`${section.year_number}:${section.section_name}`));
     return (ctx.sections||[]).filter(section=>keys.has(`${section.year_number}:${section.section_name}`)).map(section=>String(section.id));
    }
    return (ctx.sections||[]).map(section=>String(section.id));
   });
   previousContext.current={departmentId,academicYear,sections:ctx.sections||[]};
   setPrecheck(null);
   if(ctx.settings?.[0]?.settings){
    const s0=ctx.settings[0].settings;
    setGridDraft({year:Number(ctx.settings[0].year_number)||availYears[0]||2,days:s0.days||[1,2,3,4,5,6],periodsPerDay:s0.periodsPerDay||6,lunchAfter:s0.lunchAfter||3,firstPeriodStart:s0.firstPeriodStart||'08:40',periodLength:s0.periodLength||50,lunchDuration:s0.lunchDuration||50,labBlockPeriods:s0.labBlockPeriods||3,excludedSlots:s0.excludedSlots||[]});
   }
   if(runsSettled.status==='fulfilled'){
    const rList=runsSettled.value.data.runs||[];
    setRuns(rList);
    if(rList.length){
     const preferredRun=rList.find(r=>r.id===activeRunId)||rList.find(r=>r.status==='done')||rList[0];
     setActiveRunId(preferredRun.id);
     sessionStorage.setItem(ACTIVE_RUN_KEY,preferredRun.id);
    }
   }
   if(verSettled.status==='fulfilled'){
    setVersions(verSettled.value.data.versions||[]);
   }else{
    setWarnBanner(errMsg(verSettled.reason));
   }
  }catch(e){setError(errMsg(e));}
 },[departmentId,academicYear,term]);
 useEffect(()=>{loadContext();},[loadContext]);

 function changeScope(ids){
  precheckRequest.current?.abort();setPrecheckBusy(false);setPrecheck(null);setError('');setSelectedSectionIds(ids);
 }
 const runPrecheck=useCallback(async(roomCountRule=roomCountOverride)=>{
  precheckRequest.current?.abort();
  if(!departmentId||!selectedYears.length||!scopeSectionIds.length){setPrecheck(null);setPrecheckBusy(false);return;}
  const controller=new AbortController();precheckRequest.current=controller;
  setPrecheckBusy(true);setError('');setPrecheck(null);
  try{
   const {data}=await api.post('/timetable/precheck',{departmentId,academicYear,program:'B.Tech',term:effectiveTerm,semester:effectiveSemester,years:selectedYears,sectionIds:scopeSectionIds,...(roomCountRule?{roomCountRule}:{})},{signal:controller.signal});
   if(!controller.signal.aborted)setPrecheck(data.precheck);
  }catch(e){if(!controller.signal.aborted)setError(errMsg(e));}finally{if(!controller.signal.aborted)setPrecheckBusy(false);}
 },[departmentId,academicYear,effectiveTerm,effectiveSemester,selectedYears,scopeSectionIds,roomCountOverride]);

 useEffect(()=>{
  if(view==='generate')runPrecheck();
  return()=>precheckRequest.current?.abort();
 },[view,runPrecheck]);

 const loadRunAndDraft=useCallback(async runId=>{
  if(!runId)return;
  try{
   const {data}=await api.get(`/timetable/runs/${runId}`);
   const run=data.run;
   setActiveRun(run);
   if(run.bestDraftId||run.status==='done'||(run.status==='cancelled'&&run.bestDraftId)){
    const dRes=await api.get(`/timetable/drafts/${run.id}`);
    setDraftState(dRes.data);
    const cls0=dRes.data.input?.classes?.[0];
    setFocusId(cur=>cur||String(cls0?.id||''));
   }
  }catch(e){/* ignore draft 404 while solving */}
 },[]);

 useEffect(()=>{if(activeRunId)loadRunAndDraft(activeRunId);},[activeRunId,loadRunAndDraft]);

 // Poll background solver while queued/solving/improving (survives refresh via sessionStorage)
 useEffect(()=>{
  if(!activeRunId||!activeRun||!['queued','pre_check','solving','improving'].includes(activeRun.status))return;
  const timer=setInterval(async()=>{
   try{
    const {data}=await api.get(`/timetable/runs/${activeRunId}`);
    setActiveRun(data.run);
    if(['done','infeasible','failed','cancelled'].includes(data.run.status)){
     clearInterval(timer);
     await loadRunAndDraft(activeRunId);
     const runsRes=await api.get('/timetable/runs',{params:{departmentId,academicYear}});
     setRuns(runsRes.data.runs||[]);
    }
   }catch{}
  },1200);
  return()=>clearInterval(timer);
 },[activeRunId,activeRun?.status,departmentId,academicYear,loadRunAndDraft]);

 const loadRoomGrid=useCallback(async()=>{
  if(!draftState?.runId)return;
  try{
   const {data}=await api.get(`/timetable/drafts/${draftState.runId}/room-grid`);
   setRoomGrid(data);
   setHalfDayCells(data.halfDayCells||{});
   const lbMap={};for(const lb of data.labBlocks||[])lbMap[lb.eventKey]=lb.assignedRoomIds||[];
   setLabBlockRooms(lbMap);
  }catch(e){setError(errMsg(e));}
 },[draftState?.runId,draftState?.revision]);

 useEffect(()=>{if(view==='review'&&reviewTab==='rooms')loadRoomGrid();},[view,reviewTab,loadRoomGrid]);

 const saveTimeGridSettings=async()=>{
  setBusy(true);setError('');
  try{
   for(const yr of selectedYears.length?selectedYears:[Number(gridDraft.year)]){
    const semForYr=(yr-1)*2+(effectiveTerm==='even'?2:1);
    await api.put('/timetable/generation-settings',{departmentId,academicYear,semester:semForYr,year:yr,settings:gridDraft});
   }
   setShowGridSettings(false);
   setNotice('Time grid settings saved.');
   await runPrecheck();
  }catch(e){setError(errMsg(e));}finally{setBusy(false);}
 };

 const startGeneration=async()=>{
  if(!scopeSectionIds.length||precheckBusy||!precheck?.ok)return;
  setBusy(true);setError('');setNotice('');
  try{
   const {data}=await api.post('/timetable/runs',{departmentId,academicYear,program:'B.Tech',term:effectiveTerm,semester:effectiveSemester,years:selectedYears,sectionIds:scopeSectionIds,timeBudgetSeconds:timeBudget,startFromPublished,...(roomCountOverride?{roomCountRule:roomCountOverride}:{})});
   setPrecheck(data.precheck);
   setActiveRunId(data.run.id);
   setActiveRun(data.run);
   setDraftState(null);
   sessionStorage.setItem(ACTIVE_RUN_KEY,data.run.id);
  }catch(e){
   if(e?.response?.data?.precheck)setPrecheck(e.response.data.precheck);
   setError(errMsg(e));
  }finally{setBusy(false);}
 };

 const cancelRun=async()=>{
  if(!activeRunId)return;
  try{const {data}=await api.post(`/timetable/runs/${activeRunId}/cancel`);setActiveRun(data.run);setNotice('Cancel requested — keeping best feasible timetable if available.');}
  catch(e){setError(errMsg(e));}
 };

 const handleSuggestion=async(sug,index,accept)=>{
  setBusy(true);setError('');
  try{
   const sid=String(sug.id||sug.suggestionId||sug.ruleId||index);
   await api.post(`/timetable/suggestions/${encodeURIComponent(sid)}/${accept?'accept':'ignore'}`,{runId:activeRun.id});
   if(accept){
    const {data}=await api.post(`/timetable/runs/${activeRun.id}/rerun`);
    setActiveRunId(data.run.id);setActiveRun(data.run);sessionStorage.setItem(ACTIVE_RUN_KEY,data.run.id);
    setNotice('Fix accepted and re-run queued.');
   }else{
    setNotice('Suggestion ignored. You can run Best-Effort to schedule as far as possible.');
   }
  }catch(e){setError(errMsg(e));}finally{setBusy(false);}
 };

 const runBestEffort=async()=>{
  if(!activeRunId)return;
  setBusy(true);setError('');
  try{
   const {data}=await api.post(`/timetable/runs/${activeRunId}/best-effort`);
   setActiveRunId(data.run.id);setActiveRun(data.run);sessionStorage.setItem(ACTIVE_RUN_KEY,data.run.id);
  }catch(e){setError(errMsg(e));}finally{setBusy(false);}
 };

 const runAgain=async()=>{
  if(!activeRunId)return;
  setBusy(true);setError('');
  try{
   const {data}=await api.post(`/timetable/runs/${activeRunId}/rerun`,roomCountOverride?{roomCountRule:roomCountOverride}:{});
   setActiveRunId(data.run.id);setActiveRun(data.run);setDraftState(null);sessionStorage.setItem(ACTIVE_RUN_KEY,data.run.id);
  }catch(e){setError(errMsg(e));}finally{setBusy(false);}
 };

 const changeFailedRunRuleMode=async(ruleId,mode,saveAsDefault)=>{
  if(!activeRunId)return;
  setBusy(true);setError('');
  try{
   await api.post(`/timetable/runs/${activeRunId}/rule-mode`,{ruleId,mode,saveAsDefault});
   const {data}=await api.get(`/timetable/runs/${activeRunId}`);
   setActiveRun(data.run);
  }catch(e){setError(errMsg(e));throw e;}finally{setBusy(false);}
 };

 const runFailedBestEffort=async()=>{
  if(!activeRunId)return;
  setBusy(true);setError('');
  try{
   const {data}=await api.post(`/timetable/runs/${activeRunId}/best-effort`);
   setActiveRunId(data.run.id);setActiveRun(data.run);setDraftState(null);sessionStorage.setItem(ACTIVE_RUN_KEY,data.run.id);
  }catch(e){setError(errMsg(e));}finally{setBusy(false);}
 };

 const runWithRoomPlan=rule=>{
  setRoomCountOverride(rule);
  document.getElementById('tgen-room-count-check')?.scrollIntoView({behavior:'smooth',block:'center'});
 };

 const switchRoomRuleAndRecheck=async rule=>{
  setBusy(true);setError('');
  try{
   const setupRes=await api.get('/room-allotments/setup',{params:{departmentId,academicYear,program:'B.Tech',view:'full'}});
   const st=setupRes.data;
   const homeByYear={1:[],2:[],3:[],4:[]};
   for(const y of [1,2,3,4])homeByYear[y]=(st.home?.[y]||[]).map(r=>r.id);
   await api.put('/room-allotments/setup',{homeByYear,allowBorrow:st.allowBorrow,roomCountRule:rule,departmentId,academicYear,program:'B.Tech'});
   setNotice(`Room plan switched to ${rule==='n_minus_1'?'n - 1':rule==='n_minus_2'?'n − 2':'n − 3'}.`);
   await runPrecheck();
  }catch(e){setError(errMsg(e));}finally{setBusy(false);}
 };

 const useRoomRuleForThisRun=async rule=>{
  setRoomCountOverride(rule);
  setNotice(`Using ${rule==='n_minus_1'?'n - 1':rule.replaceAll('_',' ')} for this generation only.`);
  await runPrecheck(rule);
 };

 const moveCell=async(taskKey,targetDay,targetPeriod)=>{
  if(!draftState?.runId||!taskKey)return;
  setBusy(true);setError('');setWarnBanner('');
  try{
   const {data}=await api.post(`/timetable/drafts/${draftState.runId}/check-move`,{taskKey,day:targetDay,period:targetPeriod,swapIfOccupied:true,apply:true});
   if(!data.allowed){
    setError(data.brokenRule?.message||data.brokenRule?.label||'Move blocked by hard rule.');
    return;
   }
   setDraftState(cur=>({...cur,revision:data.revision,draft:data.draft,checkerReport:data.ruleReport}));
   if(data.warnings?.length){
    setWarnBanner(`Moved with preference notice: ${data.warnings.map(w=>w.reason||w.label).join('; ')}`);
   }else{
    setNotice('Cell moved and verified by independent rule checker.');
   }
  }catch(e){setError(errMsg(e));}finally{setBusy(false);setDragTaskKey('');}
 };

 const autoAssignRooms=async()=>{
  if(!draftState?.runId)return;
  setBusy(true);setError('');
  try{
   const {data}=await api.post(`/timetable/drafts/${draftState.runId}/rooms/auto-assign`);
   setRoomGrid(data);
   setHalfDayCells(data.halfDayCells||{});
   const lbMap={};for(const lb of data.labBlocks||[])lbMap[lb.eventKey]=lb.assignedRoomIds||[];
   setLabBlockRooms(lbMap);
   setDraftState(cur=>({...cur,revision:data.revision,draft:{...cur.draft,roomAssignments:data.roomAssignments}}));
   setNotice('Rooms & labs auto-assigned within half-day room count limits.');
  }catch(e){setError(errMsg(e));}finally{setBusy(false);}
 };

 const saveRoomGrid=async()=>{
  if(!draftState?.runId)return;
  setBusy(true);setError('');
  try{
   const {data}=await api.put(`/timetable/drafts/${draftState.runId}/rooms`,{halfDayCells,labBlockRooms});
   setRoomGrid(data);
   setDraftState(cur=>({...cur,revision:data.revision,draft:{...cur.draft,roomAssignments:data.roomAssignments}}));
   setNotice('Room and lab assignments saved and verified.');
  }catch(e){setError(errMsg(e));}finally{setBusy(false);}
 };

 const handleSignedFile=e=>{
  const file=e.target.files?.[0];
  if(!file)return;
  const reader=new FileReader();
  reader.onload=()=>{
   const b64=String(reader.result||'').split(',')[1]||'';
   setSignedDocDraft({fileName:file.name,mimeType:file.type||'application/pdf',fileSize:file.size,contentBase64:b64});
  };
  reader.readAsDataURL(file);
 };

 const publishTimetable=async()=>{
  if(!draftState?.runId)return;
  setBusy(true);setError('');
  try{
   const {data}=await api.post(`/timetable/drafts/${draftState.runId}/publish`,signedDocDraft?{signedDocument:signedDocDraft}:{});
   setNotice(`Published Timetable v${data.versionNumber}! Previous version preserved; ${data.notifiedUsers} students & faculty notified.`);
   const verRes=await api.get('/timetable/versions',{params:{departmentId,academicYear}});
   setVersions(verRes.data.versions||[]);
  }catch(e){setError(errMsg(e));}finally{setBusy(false);}
 };

 const activeClasses=draftState?.input?.classes||[];
 const activeTeachers=draftState?.input?.teachers||[];
 const activeRoomsMap=useMemo(()=>new Map((draftState?.input?.rooms||[]).map(r=>[String(r.id),{...r,name:r.name||r.room_name||r.room_code||r.id}])),[draftState]);
 const currentFocusClass=activeClasses.find(c=>String(c.id)===String(focusId))||activeClasses[0];
 const currentFocusTeacher=activeTeachers.find(t=>String(t.id)===String(focusId))||activeTeachers[0];
 const matrixColumns=useMemo(()=>{
  const yrSettings=(draftState?.input?.years||[]).find(y=>Number(y.year)===Number(currentFocusClass?.year))||draftState?.input?.years?.[0]||{};
  return formatPeriodTimes(yrSettings);
 },[draftState,currentFocusClass]);
 const matrixDays=useMemo(()=>(currentFocusClass?.days||[1,2,3,4,5,6]).map(Number),[currentFocusClass]);

 const visibleEvents=useMemo(()=>{
  const evs=draftState?.draft?.events||[];
  if(gridMode==='section')return evs.filter(e=>currentFocusClass&&(e.classIds||[]).includes(String(currentFocusClass.id)));
  return evs.filter(e=>currentFocusTeacher&&((e.teacherIds||[]).includes(String(currentFocusTeacher.id))||(e.secondPersonIds||[]).includes(String(currentFocusTeacher.id))));
 },[draftState,gridMode,currentFocusClass,currentFocusTeacher]);

 const liveVersion=versions.find(v=>v.status==='published');
 const roomCount=precheck?.roomCount||activeRun?.roomCountSummary;

 return <main className="tgen">
  <nav className="tgen-wizard-steps tgen-no-print" aria-label="Timetable wizard steps">
   <button type="button" className="tgen-step done" onClick={()=>onNavigate?.('HOD Assignment Sheets')}><span>1</span>HOD Assignment Sheets</button>
   <button type="button" className="tgen-step done" onClick={()=>onNavigate?.('Rooms and Labs')}><span>2</span>Rooms &amp; Labs</button>
   <button type="button" className="tgen-step done" onClick={()=>onNavigate?.('Rules and checks')}><span>3</span>Rules &amp; checks</button>
   <button type="button" className={`tgen-step ${view==='generate'?'active':draftState?'done':''}`} onClick={()=>setView('generate')}><span>4</span>Pre-check &amp; Generate</button>
   <button type="button" className={`tgen-step ${view==='review'?'active':''}`} disabled={!draftState} onClick={()=>setView('review')}><span>5</span>Review, Rooms &amp; Publish</button>
  </nav>

  <header className="tgen-head tgen-no-print">
   <div>
    <div className="tgen-eyebrow">ACADEMIC COORDINATOR · AUTOMATIC TIMETABLE GENERATOR WIZARD</div>
    <h1>{view==='generate'?'Generate Timetable':'Generate and Review'}</h1>
   </div>
   <div className="tgen-tabs">
    <button className={`tgen-tab ${view==='generate'?'active':''}`} onClick={()=>setView('generate')}>Pre-check & Generate</button>
    <button className={`tgen-tab ${view==='review'?'active':''}`} disabled={!draftState} onClick={()=>setView('review')}>Review, Rooms & Publish</button>
   </div>
  </header>

  <section className="tgen-card tgen-no-print">
   <div className="tgen-controls">
    <label className="tgen-field">Department
     <select value={departmentId} onChange={e=>setDepartmentId(e.target.value)}>
      {departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}
     </select>
    </label>
    <label className="tgen-field">Calendar Academic Year
     <input type="text" list="tgen-ay-list" value={academicYear} onChange={e=>setAcademicYear(e.target.value)}/>
     <datalist id="tgen-ay-list">
      {(contextData.availableAcademicYears||[]).map(y=><option key={y} value={y}/>)}
     </datalist>
     <small>Example: 2026-2027. Batch years come from the HOD sheet.</small>
    </label>
    <label className="tgen-field">Term
     <select value={effectiveTerm} onChange={e=>setTerm(e.target.value)}>
      <option value="odd">Odd term (Sem I, III, V, VII)</option>
      <option value="even">Even term (Sem II, IV, VI, VIII)</option>
     </select>
    </label>
    <button type="button" className="tgen-btn" onClick={()=>setShowGridSettings(v=>!v)}><Settings size={15}/>Time grid</button>
   </div>

   {(contextData.batches||[]).length>0&&<div className="tgen-batch-strip">
    {(contextData.batches||[]).map(b=><div key={b.yearOfStudy} className={`tgen-batch-chip ${selectedYears.includes(Number(b.yearOfStudy))?(b.hasCourses?'ok':'warn'):'unselected'}`}>
     <strong>{b.batchAcademicYear?`Batch ${b.batchAcademicYear}`:`Year ${ROMAN[b.yearOfStudy]||b.yearOfStudy}`}</strong>
     <span>→ Year {ROMAN[b.yearOfStudy]||b.yearOfStudy} · Sem {b.activeSemester}</span>
     {!selectedYears.includes(Number(b.yearOfStudy))&&<small>Not selected · </small>}<small>{b.courseCount} courses · {b.sectionCount} sections</small>
    </div>)}
   </div>}

   <TimetableScopePicker sections={contextData.sections||[]} selectedIds={scopeSectionIds} onChange={changeScope} disabled={busy}/>

   {showGridSettings&&<div className="tgen-card" style={{marginTop:12,background:'#f8fafc'}}>
    <h3 style={{margin:'0 0 10px',fontSize:15}}>Time Grid Settings (applies to selected years)</h3>
    <div className="tgen-controls">
     <label className="tgen-field">Periods / Day<input type="number" min="2" max="12" value={gridDraft.periodsPerDay} onChange={e=>setGridDraft({...gridDraft,periodsPerDay:Number(e.target.value)})}/></label>
     <label className="tgen-field">Lunch After Period<input type="number" min="1" max="10" value={gridDraft.lunchAfter} onChange={e=>setGridDraft({...gridDraft,lunchAfter:Number(e.target.value)})}/></label>
     <label className="tgen-field">First Period Start<input type="text" value={gridDraft.firstPeriodStart} onChange={e=>setGridDraft({...gridDraft,firstPeriodStart:e.target.value})}/></label>
     <label className="tgen-field">Period Length (min)<input type="number" min="20" max="120" value={gridDraft.periodLength} onChange={e=>setGridDraft({...gridDraft,periodLength:Number(e.target.value)})}/></label>
     <label className="tgen-field">Lab block (periods)<input type="number" min="2" max="6" value={gridDraft.labBlockPeriods||3} onChange={e=>setGridDraft({...gridDraft,labBlockPeriods:Number(e.target.value)})}/></label>
    </div>
    <div className="tgen-pills" style={{marginTop:10}}>
     {[1,2,3,4,5,6].map(d=>{const on=gridDraft.days.includes(d);return <button type="button" key={d} className={`tgen-pill ${on?'selected':''}`} onClick={()=>setGridDraft({...gridDraft,days:on?gridDraft.days.filter(x=>x!==d):[...gridDraft.days,d].sort()})}>{DAY_NAMES[d]}</button>;})}
     <button type="button" className="tgen-btn primary" disabled={busy} onClick={saveTimeGridSettings}>Save Grid</button>
    </div>
   </div>}
  </section>

  {error&&<div className="tgen-alert error tgen-no-print"><span><AlertCircle size={16} style={{verticalAlign:'text-bottom',marginRight:6}}/>{error}</span><button className="tgen-btn" onClick={()=>setError('')}>Dismiss</button></div>}
  {warnBanner&&<div className="tgen-alert warn tgen-no-print"><span>{warnBanner}</span><button className="tgen-btn" onClick={()=>setWarnBanner('')}>Dismiss</button></div>}
  {notice&&<div className="tgen-alert success tgen-no-print"><span>{notice}</span><button className="tgen-btn" onClick={()=>setNotice('')}>Dismiss</button></div>}

  {view==='generate'&&<>
   {roomCount&&<section className="tgen-card" id="tgen-room-count-check">
    <h2 style={{margin:'0 0 8px',fontSize:16}}>Room Count Check ({roomCount.planLabel})</h2>
    <label className="tgen-field" style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',margin:'8px 0'}}>
     Room plan for this run
     <select value={roomCountOverride||contextData.roomPoolSettings?.room_count_rule||'all_assigned_rooms'} onChange={event=>useRoomRuleForThisRun(event.target.value)} disabled={busy||precheckBusy}>
      <option value="all_assigned_rooms">Use all assigned rooms</option>
      <option value="n_minus_2">Enforce n - 2 rooms</option>
      <option value="n_minus_3">Enforce n - 3 rooms</option>
     </select>
    </label>
    {(roomCountOverride||contextData.roomPoolSettings?.room_count_rule)==='n_minus_2'&&Number(roomCount.classesCount)>2&&<p style={{margin:'4px 0 8px',fontSize:13,color:'#92400e'}}>This plan limits ordinary classes to {Number(roomCount.classesCount)-2} rooms at a time. Select "Use all assigned rooms" if those rooms are available for this timetable.</p>}
    <div className="tgen-room-stats">
     <div className="tgen-stat-box"><span>Classes (n)</span><strong>{roomCount.classesCount}</strong></div>
     <div className="tgen-stat-box"><span>Planned Rooms</span><strong>{roomCount.plannedRooms??roomCount.targetRooms}</strong></div>
     <div className="tgen-stat-box"><span>Assigned Rooms</span><strong>{roomCount.assignedRooms??roomCount.activeRooms}</strong></div>
    </div>
    <p style={{margin:'6px 0',fontSize:14,color:roomCount.ok?'#166534':'#991b1b',fontWeight:600}}>{roomCount.message}</p>
    {!roomCount.ok&&<div className="tgen-pills">
     {roomCount.remedies?.some(r=>r.code==='use_n_minus_2')&&<button type="button" className="tgen-btn" onClick={()=>switchRoomRuleAndRecheck('n_minus_2')}>Use n - 2</button>}
     {roomCount.remedies?.some(r=>r.code==='add_room')&&<button type="button" className="tgen-btn" onClick={()=>onNavigate?.('Rooms and Labs')}>Add a room (Rooms & Labs)</button>}
    </div>}
   </section>}

   <section className="tgen-card">
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',flexWrap:'wrap',gap:10}}>
     <div>
      <h2 style={{margin:0,fontSize:16}}>Pre-check Verification</h2>
      <p style={{margin:'2px 0 0',fontSize:13,color:'#64748b'}}>{precheck?`${precheck.blockingCount||0} blocking problem(s), ${precheck.warningCount||0} warning(s).`:selectedSectionIds.length?'Checking HOD sheet, rooms & labs, and rules...':'Select at least one active section above to run the pre-check.'}</p>
     </div>
     <button type="button" className="tgen-btn" disabled={precheckBusy||!scopeSectionIds.length} onClick={()=>runPrecheck()}><RefreshCw size={15}/>Re-run Pre-check</button>
    </div>

    {precheck&&<div className="tgen-precheck-grid">
     {(precheck.checks||[]).map(chk=>{
      const statusCls=chk.ok?'pass':(chk.severity==='warning'?'warn':'fail');
      const badItems=(chk.items||[]).filter(i=>i&&i.ok===false);
      return <div key={chk.code} className={`tgen-check-row ${statusCls}`}>
       <div>
        <strong>{chk.title}</strong>
        {chk.ok?<p style={{margin:'2px 0 0',fontSize:13,color:'#166534'}}>Passed</p>:badItems.map((it,idx)=><p key={idx} style={{margin:'2px 0 0',fontSize:13}}>{it.message||`${it.subject||it.section||'Issue'}`}</p>)}
        {chk.code==='section_period_totals'&&(chk.items||[]).map((it,idx)=><details key={`rows-${idx}`} style={{margin:'6px 0 2px',fontSize:12}}>
         <summary style={{cursor:'pointer',color:'#475569'}}>Counted rows for {it.section}: {(it.countedRows||[]).length} included, {(it.excludedRows||[]).length} excluded</summary>
         <div style={{marginTop:5,display:'grid',gap:3}}>
          {(it.countedRows||[]).map((row,rowIdx)=><div key={`counted-${rowIdx}`}>{row.subject} · {row.type} · {row.periods} period(s) · {row.source}</div>)}
          {(it.excludedRows||[]).map((row,rowIdx)=><div key={`excluded-${rowIdx}`} style={{color:'#64748b'}}>{row.subject} · {row.type} · {row.periods} period(s) · {row.source} · not added: {row.reason}</div>)}
         </div>
        </details>)}
       </div>
       {!chk.ok&&chk.fixStep&&onNavigate&&<button type="button" className="tgen-btn" onClick={()=>onNavigate(chk.fixStep)}>{chk.fixLabel||'Fix'}<ArrowRight size={14}/></button>}
      </div>;
     })}
    </div>}

    <div style={{marginTop:16,display:'flex',flexWrap:'wrap',gap:12,alignItems:'center',justifyContent:'space-between'}}>
     <div style={{display:'flex',gap:12,alignItems:'center',flexWrap:'wrap'}}>
      <label className="tgen-field" style={{display:'flex',alignItems:'center',gap:6}}>Time Budget
       <select value={timeBudget} onChange={e=>setTimeBudget(Number(e.target.value))}>
        <option value={20}>20s (Fast)</option>
        <option value={60}>60s (Balanced)</option>
        <option value={300}>300s (Deep)</option>
       </select>
      </label>
      <label style={{display:'flex',alignItems:'center',gap:6,fontSize:13}}><input type="checkbox" checked={startFromPublished} onChange={e=>setStartFromPublished(e.target.checked)}/>Stay close to published timetable</label>
     </div>
     <button type="button" className="tgen-btn primary" disabled={busy||precheckBusy||!scopeSectionIds.length||!precheck?.ok} onClick={startGeneration}><Play size={16}/>Generate Timetable</button>
    </div>
   </section>

   {activeRun&&activeRun.status!=='failed'&&<section className="tgen-card">
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',flexWrap:'wrap',gap:10}}>
     <div>
      <h2 style={{margin:0,fontSize:16}}>Generation Run Status: {activeRun.status.toUpperCase()}</h2>
      <p style={{margin:'4px 0 0',fontSize:13,color:'#475569'}}>Phase: {activeRun.phase} · Elapsed: {(activeRun.elapsedMs/1000).toFixed(2)}s{activeRun.solverStages?.length?` · Stages: ${activeRun.solverStages.map(s=>`${s.stage} (${s.elapsedMs}ms)`).join(' -> ')}`:''}</p>
     </div>
     {['queued','pre_check','solving','improving'].includes(activeRun.status)&&<button type="button" className="tgen-btn danger" onClick={cancelRun}><Square size={14}/>Cancel (keep best)</button>}
     {(activeRun.status==='done'||(activeRun.status==='cancelled'&&activeRun.bestDraftId))&&<button type="button" className="tgen-btn primary" onClick={()=>setView('review')}><ShieldCheck size={15}/>Open Review & Assign Rooms</button>}
    </div>

    {false&&activeRun.status==='infeasible'&&<div style={{marginTop:14}}>
     <div className="tgen-alert error" style={{marginBottom:10}}>
      <div><strong>Strict rules clash together:</strong>{(activeRun.conflictingRules||activeRun.violations||[]).map((r,i)=><div key={i}>• {r.label||r.message}</div>)}</div>
     </div>
     <h3 style={{fontSize:14,margin:'8px 0'}}>Ranked Verified Fixes</h3>
     {(activeRun.suggestions||[]).length?activeRun.suggestions.map((sug,i)=><div key={i} className="tgen-check-row warn" style={{marginBottom:8}}>
      <div><strong>{sug.description||sug.label}</strong><small style={{display:'block'}}>Cost: {sug.cost?.preferredRulesWorsened??0} preferred rule(s) affected</small></div>
      <div style={{display:'flex',gap:8}}>
       <button type="button" className="tgen-btn primary" disabled={busy||!sug.verified} onClick={()=>handleSuggestion(sug,i,true)}>Accept & Re-run</button>
       <button type="button" className="tgen-btn" disabled={busy} onClick={()=>handleSuggestion(sug,i,false)}>Ignore</button>
      </div>
     </div>):<p style={{fontSize:13,color:'#64748b'}}>No single automatic relaxation resolved the conflict. Adjust strict rules or run Best-Effort.</p>}
     <button type="button" className="tgen-btn" style={{marginTop:8}} disabled={busy} onClick={runBestEffort}>Produce Best-Effort Timetable (keep rules report)</button>
    </div>}
   </section>}
   {['failed','infeasible'].includes(activeRun?.status)&&<FailedRunCard run={activeRun} onRuleMode={changeFailedRunRuleMode} onRunAgain={runAgain} onBestEffort={runFailedBestEffort} onNavigate={onNavigate} onRoomPlan={runWithRoomPlan}/>}
  </>}

  {view==='review'&&draftState&&<>
   <section className="tgen-card tgen-no-print" style={{display:'flex',justifyContent:'space-between',alignItems:'center',flexWrap:'wrap',gap:10}}>
    <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
     <button type="button" className={`tgen-tab ${reviewTab==='matrix'?'active':''}`} onClick={()=>setReviewTab('matrix')}>Schedule Matrix & Rules</button>
     <button type="button" className={`tgen-tab ${reviewTab==='rooms'?'active':''}`} onClick={()=>setReviewTab('rooms')}>Assign Rooms</button>
     <button type="button" className={`tgen-tab ${reviewTab==='publish'?'active':''}`} onClick={()=>setReviewTab('publish')}>Publish & Export</button>
    </div>
    <label style={{fontSize:13,fontWeight:600}}>Run Draft:
     <select style={{marginLeft:8,padding:'6px 10px',borderRadius:6,border:'1px solid #cbd5e1'}} value={activeRunId} onChange={e=>setActiveRunId(e.target.value)}>
      {runs.filter(r=>r.status==='done'||r.bestDraftId).map(r=><option key={r.id} value={r.id}>{new Date(r.createdAt).toLocaleString()} ({r.status} · {(r.elapsedMs/1000).toFixed(2)}s)</option>)}
     </select>
    </label>
   </section>

   {reviewTab==='matrix'&&<>
    <section className="tgen-card">
     <h2 style={{margin:'0 0 8px',fontSize:16}}>Rule Report (rev {draftState.revision})</h2>
     <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(260px,1fr))',gap:12}}>
      <div className="tgen-check-row pass" style={{display:'block'}}>
       <strong>Strict Rules Met ({(draftState.checkerReport?.strictMet||draftState.draft?.strictMet||[]).length})</strong>
       <ul style={{margin:'6px 0 0',paddingLeft:18,fontSize:13}}>
        {(draftState.checkerReport?.strictMet||draftState.draft?.strictMet||[]).slice(0,8).map((r,i)=><li key={i}>{r.label||r.title}</li>)}
       </ul>
      </div>
      <div className={`tgen-check-row ${(draftState.checkerReport?.preferredBroken||draftState.draft?.preferredBroken||[]).length?'warn':'pass'}`} style={{display:'block'}}>
       <strong>Preferences That Gave Way ({(draftState.checkerReport?.preferredBroken||draftState.draft?.preferredBroken||[]).length})</strong>
       {(draftState.checkerReport?.preferredBroken||draftState.draft?.preferredBroken||[]).length?<ul style={{margin:'6px 0 0',paddingLeft:18,fontSize:13}}>
        {(draftState.checkerReport?.preferredBroken||draftState.draft?.preferredBroken||[]).map((r,i)=><li key={i}><b>{r.label}:</b> {r.reason}</li>)}
       </ul>:<p style={{margin:'6px 0 0',fontSize:13}}>All preference rules held without trade-offs.</p>}
      </div>
     </div>
    </section>

    <section className="tgen-card">
     <div className="tgen-no-print" style={{display:'flex',justifyContent:'space-between',alignItems:'center',flexWrap:'wrap',gap:10}}>
      <div style={{display:'flex',gap:8}}>
       <button type="button" className={`tgen-tab ${gridMode==='section'?'active':''}`} onClick={()=>{setGridMode('section');setFocusId(String(activeClasses[0]?.id||''));}}>Per Section</button>
       <button type="button" className={`tgen-tab ${gridMode==='faculty'?'active':''}`} onClick={()=>{setGridMode('faculty');setFocusId(String(activeTeachers[0]?.id||''));}}>Per Faculty</button>
      </div>
      <select style={{padding:'7px 12px',borderRadius:8,border:'1px solid #cbd5e1',fontSize:14}} value={focusId} onChange={e=>setFocusId(e.target.value)}>
       {gridMode==='section'?activeClasses.map(c=><option key={c.id} value={c.id}>{c.name}</option>):activeTeachers.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
     </div>
     <p style={{fontSize:12,color:'#64748b',margin:'8px 0 0'}}>Drag a cell onto another period (or click a cell then click destination) to edit & swap — checked live by the shared rule checker.</p>

     <div className="tgen-matrix-wrap">
      <table className="tgen-matrix">
       <thead>
        <tr><th>Day</th>{matrixColumns.map(col=><th key={col.period} className={col.isLunch?'lunch-col':''}><div>{col.label}</div><small style={{fontWeight:500}}>{col.time}</small></th>)}</tr>
       </thead>
       <tbody>
        {matrixDays.map(day=><tr key={day}>
         <th>{DAY_NAMES[day]||`Day ${day}`}</th>
         {matrixColumns.map(col=>{
          if(col.isLunch)return <td key="lunch" className="lunch-col">LUNCH</td>;
          const p=col.period;
          const eventsAtSlot=visibleEvents.filter(e=>Number(e.day)===day&&Number(e.period)<=p&&p<Number(e.period)+Number(e.periodCount||1));
          const ev=eventsAtSlot[0];
          const blockEvents=ev?.electiveBlockId?eventsAtSlot.filter(item=>item.electiveBlockId===ev.electiveBlockId&&item.alignmentKey===ev.alignmentKey):ev?[ev]:[];
          const isStart=ev&&Number(ev.period)===p;
          if(ev&&!isStart)return null; // spanned
          const colSpan=ev?Number(ev.periodCount||1):1;
          const roomIds=ev?([...new Set(blockEvents.flatMap(item=>draftState.draft?.roomAssignments?.[item.key]||item.labRoomIds||[item.roomId].filter(Boolean))) ]):[];
          const roomLabel=roomIds.map(id=>activeRoomsMap.get(String(id))?.name||id).join(' + ');
          const staffLabel=[...new Set(blockEvents.flatMap(item=>item.teacherIds||[]))].map(tid=>activeTeachers.find(t=>String(t.id)===String(tid))?.name||tid).join(', ');
          return <td key={p} colSpan={colSpan}
           onDragOver={e=>e.preventDefault()}
           onDrop={()=>{if(dragTaskKey&&!ev?.electiveBlockId)moveCell(dragTaskKey,day,p);}}
           onClick={()=>{if(ev?.electiveBlockId)return;if(dragTaskKey&&(!ev||dragTaskKey!==ev.key))moveCell(dragTaskKey,day,p); else if(ev)setDragTaskKey(dragTaskKey===ev.key?'':ev.key);}}>
           {ev?<div draggable={!ev.electiveBlockId} onDragStart={()=>{if(!ev.electiveBlockId)setDragTaskKey(ev.key);}} className={`tgen-cell ${ev.type} ${dragTaskKey===ev.key?'selected':''}`}>
            {ev.electiveBlockId?<><span className="tgen-cell-title">{ev.electiveBlockName||ev.electiveBlockCode||'Elective'} · {blockEvents.map(item=>item.subjectName||item.electiveCourseCode||item.key).join(' / ')}</span><span className="tgen-cell-meta">{blockEvents.map(item=>`${item.subjectName||item.electiveCourseCode}: ${(item.teacherIds||[]).map(tid=>activeTeachers.find(t=>String(t.id)===String(tid))?.name||tid).join(', ')}`).join(' · ')}</span></>:<span className="tgen-cell-title">{ev.subjectName||ev.key}</span>}
            <span className="tgen-cell-meta">{gridMode==='section'?(staffLabel||ev.type):(ev.classIds||[]).map(cid=>activeClasses.find(c=>String(c.id)===String(cid))?.name||cid).join(', ')}</span>
            {roomLabel&&<span className="tgen-cell-meta">Room: {roomLabel}</span>}
           </div>:<div style={{color:'#cbd5e1',textAlign:'center',padding:8}}>Free</div>}
          </td>;
         })}
        </tr>)}
       </tbody>
      </table>
     </div>
    </section>
   </>}

   {reviewTab==='rooms'&&roomGrid&&<>
    {roomGrid.clashes?.length>0&&<div className="tgen-alert error"><div><strong>Room Clashes:</strong>{roomGrid.clashes.map((c,i)=><div key={i}>• {c}</div>)}</div></div>}
    <section className="tgen-card">
     <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',flexWrap:'wrap',gap:10,marginBottom:12}}>
      <h2 style={{margin:0,fontSize:16}}>Classroom Half-Day Grid (FN / AN)</h2>
      <div style={{display:'flex',gap:8}}>
       <button type="button" className="tgen-btn" disabled={busy} onClick={autoAssignRooms}>Auto-assign Rooms & Labs</button>
       <button type="button" className="tgen-btn primary" disabled={busy} onClick={saveRoomGrid}>Save Room Assignments</button>
      </div>
     </div>
     <div className="tgen-matrix-wrap">
      <table className="tgen-matrix tgen-assign-grid">
       <thead>
        <tr>
         <th rowSpan={2}>Classroom</th>
         {(roomGrid.days||[]).map(d=><th key={d} colSpan={2}>{DAY_NAMES[d]||`Day ${d}`}</th>)}
        </tr>
        <tr>
         {(roomGrid.days||[]).map(d=><React.Fragment key={d}><th>FN</th><th>AN</th></React.Fragment>)}
        </tr>
       </thead>
       <tbody>
        {(roomGrid.classrooms||[]).map(room=><tr key={room.id}>
         <th>{room.name}{room.year?` (Y${room.year})`:''}</th>
         {(roomGrid.days||[]).map(d=>['FN','AN'].map(hd=>{
          const k=`${room.id}:${d}:${hd}`;
          const bookedBy=roomGrid.publishedBookings?.[k];
          return <td key={k}>
           {bookedBy?<div className="booked-cell" title="Booked in another published timetable">Pub: {bookedBy}</div>:
            <select aria-label={`${room.name} ${DAY_NAMES[d]} ${hd}`} value={halfDayCells[k]||''} onChange={e=>setHalfDayCells({...halfDayCells,[k]:e.target.value})}>
             <option value="">— Free —</option>
             {(roomGrid.sections||[]).map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
            </select>}
          </td>;
         }))}
        </tr>)}
       </tbody>
      </table>
     </div>
    </section>

    <section className="tgen-card">
     <h2 style={{margin:'0 0 10px',fontSize:16}}>Lab Blocks Assignment</h2>
     <div className="tgen-matrix-wrap">
      <table className="tgen-matrix">
       <thead><tr><th>Section</th><th>Lab Course</th><th>Slot</th><th>Assigned Lab Room(s) / Pair</th></tr></thead>
       <tbody>
        {(roomGrid.labBlocks||[]).map(lb=>{
         const current=labBlockRooms[lb.eventKey]||lb.assignedRoomIds||[];
         const options=lb.allowedRoomGroups?.length?lb.allowedRoomGroups:(roomGrid.labRooms||[]).map(r=>[r.id]);
         return <tr key={lb.eventKey}>
          <td>{lb.sectionNames.join(', ')}</td>
          <td><b>{lb.subjectName}</b></td>
          <td>{DAY_NAMES[lb.day]} {lb.halfDay} (P{lb.period}–{lb.period+lb.periodCount-1})</td>
          <td>
           <select value={current.join(',')} onChange={e=>setLabBlockRooms({...labBlockRooms,[lb.eventKey]:e.target.value?e.target.value.split(','):[]})}>
            <option value="">Select lab room / pair</option>
            {options.map((grp,idx)=>{
             const val=grp.join(',');
             const label=grp.map(id=>roomGrid.labRooms?.find(r=>String(r.id)===String(id))?.name||activeRoomsMap.get(String(id))?.name||id).join(' + ');
             return <option key={idx} value={val}>{label}</option>;
            })}
           </select>
          </td>
         </tr>;
        })}
       </tbody>
      </table>
     </div>
    </section>
   </>}

   {reviewTab==='publish'&&<>
    <section className="tgen-card">
     <h2 style={{margin:'0 0 8px',fontSize:16}}>Publish & Official Signed Timetable</h2>
     <p style={{fontSize:13,color:'#475569'}}>Publishing replaces only the selected sections, keeps prior versions as history, and notifies students and faculty.</p>
     <div style={{display:'grid',gap:12,marginTop:12}}>
      <label className="tgen-field">Official Signed Timetable (PDF / Image)
       <input type="file" accept=".pdf,image/*" onChange={handleSignedFile}/>
      </label>
      {signedDocDraft&&<span style={{fontSize:13,color:'#0f766e'}}>Selected file: {signedDocDraft.fileName} ({Math.round(signedDocDraft.fileSize/1024)} KB)</span>}
      <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
       <button type="button" className="tgen-btn primary" disabled={busy} onClick={publishTimetable}><CheckCircle2 size={16}/>Publish Canonical Timetable</button>
       <button type="button" className="tgen-btn" onClick={()=>window.print()}><Printer size={15}/>Print View</button>
       {liveVersion&&<>
        <a className="tgen-btn" href={`/api/timetable/exports?versionId=${liveVersion.id}&format=pdf`} target="_blank" rel="noreferrer"><Download size={15}/>Export PDF</a>
        <a className="tgen-btn" href={`/api/timetable/exports?versionId=${liveVersion.id}&format=xlsx&view=section`} target="_blank" rel="noreferrer"><Download size={15}/>Excel (Sections)</a>
        <a className="tgen-btn" href={`/api/timetable/exports?versionId=${liveVersion.id}&format=xlsx&view=faculty`} target="_blank" rel="noreferrer"><Download size={15}/>Excel (Faculty)</a>
       </>}
      </div>
     </div>
    </section>

    <section className="tgen-card">
     <h2 style={{margin:'0 0 8px',fontSize:16}}>Version History</h2>
     <table className="tgen-matrix">
      <thead><tr><th>Version</th><th>Status</th><th>Published</th><th>Signed Copy</th><th>Exports</th></tr></thead>
      <tbody>
       {versions.map(v=><tr key={v.id}>
        <td><b>v{v.version_number}</b></td>
        <td>{v.status}</td>
        <td>{v.published_at?new Date(v.published_at).toLocaleString():'—'}</td>
        <td>{v.has_signed_document?<a href={`/api/timetable/versions/${v.id}/signed-document`} target="_blank" rel="noreferrer">{v.signed_file_name||'Download Signed Copy'}</a>:'Not uploaded'}</td>
        <td><a href={`/api/timetable/exports?versionId=${v.id}&format=xlsx`}>XLSX</a> · <a href={`/api/timetable/exports?versionId=${v.id}&format=pdf`}>PDF</a></td>
       </tr>)}
      </tbody>
     </table>
    </section>
   </>}
  </>}
 </main>;
}
