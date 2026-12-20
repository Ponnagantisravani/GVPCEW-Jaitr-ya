import {Router} from '../utils/router.js';
import {requireAuth,allowRoles} from '../middleware/auth.js';
import {pool} from '../config/db.js';
import {env} from '../config/env.js';
import {requireDepartment} from '../services/academicAccess.js';
import {buildTimetableSolverInput} from '../services/timetableInput.js';
import {activeSemesterFor,batchYearOfStudy,normalizeTerm,parseAcademicYearSpan,resolveBatchesForTerm} from '../services/timetableBatchTerm.js';
import {syncTimetableAssignments} from '../services/timetablePublication.js';
import {applySectionPeriodLedger} from '../services/sectionPeriodLedger.js';
import {updateRuleWithAudit} from '../services/timetableRuleRegistry.js';
import {applyAllFixesToSnapshot,applyFixToSnapshot} from '../services/timetableRunFixes.js';
import * as XLSX from 'xlsx';
import {PDFDocument,StandardFonts,rgb} from 'pdf-lib';

export const timetableRunsRouter=Router();
timetableRunsRouter.use(requireAuth,allowRoles('academic_coordinator','admin','hod'));
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function coordinatorOnly(req){if(!['academic_coordinator','admin'].includes(req.user.activeRole||req.user.role))fail(403,'HOD access is read-only for timetable generation.');}
async function runFor(req,id,db=pool,{write=false}={}){
 if(!UUID.test(String(id)))fail(400,'Choose a valid run ID.');
 const row=(await db.query(`select r.*,d.name as department_name,
  (select count(*) from timetable_runs earlier where earlier.department_id=r.department_id and (earlier.created_at<r.created_at or (earlier.created_at=r.created_at and earlier.id<=r.id))) as run_number
  from timetable_runs r join departments d on d.id=r.department_id where r.id=$1`,[id])).rows[0];if(!row)fail(404,'Timetable run not found.');
 await requireDepartment(req,row.department_id,db);if(write)coordinatorOnly(req);
 if(['failed','infeasible'].includes(row.status)&&!row.input_snapshot?.roomCountContext){
  const semesters=row.scope?.term==='even'?[2,4,6,8]:[1,3,5,7];
  const count=(await db.query(`select count(distinct (year_number,section_name))::int as count from academic_sections where department_id=$1 and year_number between 1 and 4 and semester_number=any($2::int[])`,[row.department_id,semesters])).rows[0]?.count;
  row.input_snapshot={...(row.input_snapshot||{}),roomCountContext:{collegeSectionCount:Math.max((row.input_snapshot?.classes||[]).length,Number(count)||0),selectedSectionCount:(row.input_snapshot?.classes||[]).length}};
 }
 return row;
}
const ROMAN_YEAR=['','I','II','III','IV'];
function sectionLabel(value,department=''){
 const match=String(value||'').match(/^([1-4])\s+(.+)$/);
 if(!match)return String(value||'');
 const aliases={'Computer Science and Engineering':'CSE','Computer Science & Engineering':'CSE','Information Technology':'IT','Electronics and Communication Engineering':'ECE','Electrical and Electronics Engineering':'EEE','Mechanical Engineering':'ME','Civil Engineering':'CE'};
 const dept=aliases[department]||department,section=String(match[2]).toLowerCase().startsWith(`${String(dept).toLowerCase()} `)?String(match[2]).slice(String(dept).length+1):match[2];
 return `${ROMAN_YEAR[Number(match[1])]||match[1]} ${dept} ${section}`.trim();
}
export function failureDiagnosis(row){
 const diagnosisStarted=Date.now();
 if(!['failed','infeasible'].includes(row.status))return null;
 const input=row.input_snapshot||{},issues=(row.violations||[]).filter(item=>item&&typeof item==='object'),tasks=input.tasks||[],classes=input.classes||[],rooms=input.rooms||[];
 const sectionNameById=new Map(classes.map(cls=>[String(cls.id),sectionLabel(cls.name||cls.id,row.department_name||'')]));
 const unplaced=issues.filter(item=>item.key||item.reasonCode||item.subjectName||(item.taskKeys||[]).length),bySubject=new Map();
 for(const issue of unplaced){const task=(issue.taskKeys||[]).map(key=>tasks.find(item=>String(item.key)===String(key))).find(Boolean),subject=issue.subjectName||task?.subjectName||issue.subjectCode||'Unplaced class',code=issue.subjectCode||task?.subjectCode||'',key=String(code||subject||issue.key),current=bySubject.get(key)||{subject,code,taskKeys:new Set(),sections:new Set()};for(const taskKey of issue.key?[issue.key]:(issue.taskKeys||[]))current.taskKeys.add(String(taskKey));for(const id of issue.classIds||[])current.sections.add(sectionNameById.get(String(id))||sectionLabel(id,row.department_name||''));for(const name of issue.sectionNames||[])current.sections.add(sectionNameById.get(String(name))||sectionLabel(name,row.department_name||''));bySubject.set(key,current);}
 const uniqueUnplaced=new Set();for(const issue of unplaced){if(issue.key)uniqueUnplaced.add(String(issue.key));else if((issue.taskKeys||[]).length)for(const key of issue.taskKeys)uniqueUnplaced.add(String(key));else uniqueUnplaced.add(String(`${issue.subjectCode}:${(issue.sectionNames||[]).join(',')}`));}
 const scheduleIssues=unplaced.filter(issue=>['schedule_capacity','room_capacity'].includes(issue.reasonCode)),labIssues=unplaced.filter(issue=>['no_free_lab','no_common_slot'].includes(issue.reasonCode));
 const ruleCauses=[],ruleCauseMap=new Map(),hardRuleIssues=[];
 for(const issue of issues){
  let ruleId=issue.ruleId||issue.rule?.id||null,matchedRule=ruleId?(input.ruleSnapshot||[]).find(rule=>String(rule.id||rule.rule_code)===String(ruleId)):null;
  if(!matchedRule&&issue.reasonCode==='lab_start_rule'){
   const text=String(issue.reason||'');matchedRule=(input.ruleSnapshot||[]).find(rule=>text.toLowerCase().includes(String(rule.title||rule.rule_code||'').toLowerCase()));ruleId=matchedRule?.id||null;
  }
  if(issue.reasonCode==='lab_start_rule'&&!matchedRule)continue;
  if(matchedRule?.hard===true||matchedRule?.can_ignore===false){hardRuleIssues.push({issue,rule:matchedRule});continue;}
  if(!(issue.causeType==='rule'||ruleId||issue.reasonCode==='lab_start_rule'))continue;
  let ruleDetail=String(issue.reason||issue.message||'This rule excludes the remaining legal start slots.');
  for(const name of issue.sectionNames||[])ruleDetail=ruleDetail.replaceAll(String(name),sectionLabel(name,row.department_name||''));
  const key=String(ruleId||issue.ruleCode||issue.reasonCode),entry=ruleCauseMap.get(key)||{id:ruleId||undefined,ruleId:ruleId||undefined,title:matchedRule?.title||issue.label||issue.rule||issue.ruleCode||'Allowed lab starts',mode:matchedRule?.mode||issue.mode||'strict',can_ignore:matchedRule?.can_ignore!==false,departmentId:matchedRule?.department_id||null,academicYear:matchedRule?.academic_year||null,year:matchedRule?.year_of_study||null,semester:matchedRule?.semester||null,kind:'rule',affectedCount:0,reportedAffectedCount:0,issueCount:0,taskKeys:new Set(),sections:new Set(),detail:ruleDetail};
  entry.issueCount+=1;entry.reportedAffectedCount=Math.max(entry.reportedAffectedCount,Number(issue.affectedCount)||0);entry.diagnosisMs=Math.max(Number(entry.diagnosisMs)||0,Number(issue.diagnosisMs)||0);for(const taskKey of issue.taskKeys||[])entry.taskKeys.add(String(taskKey));for(const name of issue.sectionNames||[])entry.sections.add(sectionLabel(name,row.department_name||''));ruleCauseMap.set(key,entry);
 }
 for(const entry of ruleCauseMap.values())ruleCauses.push({...entry,affectedCount:Math.max(entry.taskKeys.size,entry.reportedAffectedCount,entry.taskKeys.size?0:entry.issueCount),taskKeys:[...entry.taskKeys],sections:[...entry.sections]});
 const selectedYears=new Set(classes.map(cls=>Number(cls.year)).filter(Number.isFinite));
 const allowBorrow=input.roomPoolSettings?.allowBorrow!==false;
 const activeClassrooms=rooms.filter(room=>{
  if(room.active===false||!['classroom','class_room'].includes(String(room.type||'classroom').toLowerCase()))return false;
  const years=(room.years||[room.year]).filter(year=>year!=null).map(Number);
  return !years.length||years.some(year=>selectedYears.has(year))||(allowBorrow&&years.length>0);
 });
 const roomRule=String(row.scope?.roomCountRule||input.roomCountRule||'all_assigned_rooms'),minus={n_minus_1:1,n_minus_2:2,n_minus_3:3}[roomRule],collegeSectionCount=Math.max(classes.length,Number(input.roomCountContext?.collegeSectionCount)||classes.length),policyRooms=minus==null?activeClassrooms.length:Math.max(1,collegeSectionCount-minus),plannedRooms=minus==null?activeClassrooms.length:(activeClassrooms.length?Math.min(policyRooms,activeClassrooms.length):policyRooms);
 const weekSlots=new Set();for(const cls of classes)for(const day of cls.days||[1,2,3,4,5,6])for(let period=1;period<=Number(cls.periodsPerDay||6);period++)weekSlots.add(`${day}:${period}`);
 let classroomDemand=0;
 for(const task of tasks){const type=String(task.type||'theory').toLowerCase();if(['lab','library','counselling','special'].includes(type))continue;if(task.outsideClassroom&&type!=='elective'&&!task.electiveBlockId)continue;const groups=type==='elective'||task.electiveBlockId?1:Math.max(1,(task.classIds||[]).length);classroomDemand+=Math.max(1,Number(task.periodCount)||1)*groups;}
 const roomSupply=plannedRooms*weekSlots.size,roomShortfall=Math.max(0,classroomDemand-roomSupply),dataCauses=[];
 const solverDiagnostic=issues.find(issue=>issue.causeType==='unresolved');
 if(solverDiagnostic)dataCauses.push({id:'solver-diagnostic',kind:'data',title:solverDiagnostic.label||'Fixed timetable resources need review',detail:solverDiagnostic.reason||'The solver found a conflict among fixed availability, grid, or resource settings. Review the affected assignments and resource settings.',affectedCount:Number(solverDiagnostic.affectedCount)||unplaced.length,action:'hod_sheet'});
 if(hardRuleIssues.length){const labels=[...new Set(hardRuleIssues.map(item=>item.rule.title||item.rule.rule_code))];dataCauses.push({id:'hard-rule-conflict',kind:'data',title:`Hard timetable rule${labels.length===1?'':'s'} block ${hardRuleIssues.length} class${hardRuleIssues.length===1?'':'es'}`,detail:`${labels.join(', ')} cannot be relaxed. Check whether the timetable grid, teacher assignment, or room data can satisfy these fixed constraints.`,affectedCount:hardRuleIssues.length,action:'hod_sheet'});}
 const teacherOverloads=[];
 for(const teacher of input.teachers||[]){
  const teacherId=String(teacher.id),assignedTasks=tasks.filter(task=>(task.teacherIds||[]).concat(task.secondPersonIds||[]).some(id=>String(id)===teacherId));
  const needed=assignedTasks.reduce((sum,task)=>sum+Math.max(1,Number(task.periodCount)||1),0);
  const maxPeriod=Math.max(1,...classes.map(cls=>Number(cls.periodsPerDay)||6)),days=new Set(classes.flatMap(cls=>(cls.days||[1,2,3,4,5,6]).map(Number))),preset=String(teacher.preset||'any'),unavailable=new Set((teacher.unavailableSlots||[]).map(slot=>`${Number(slot[0])}:${Number(slot[1])}`));
  let free=Array.isArray(teacher.availableSlots)?teacher.availableSlots.length:[...days].reduce((count,day)=>count+Array.from({length:maxPeriod},(_,index)=>index+1).filter(period=>(preset!=='mornings'||period<=3)&&(preset!=='afternoons'||period>3)&&!unavailable.has(`${day}:${period}`)).length,0);
  free-=((input.blockedSlots||[]).filter(slot=>String(slot.teacherId||'')===teacherId).length);
  const capacity=Math.max(0,Math.min(free,Number(teacher.maxPerWeek)||30));
  const affected=unplaced.filter(issue=>assignedTasks.some(task=>String(task.key)===String(issue.key)));
  if(needed>capacity&&affected.length)teacherOverloads.push({teacher,assignedTasks,needed,free:capacity,affectedCount:affected.length});
 }
 if(teacherOverloads.length){
  for(const overload of teacherOverloads){const teacherName=overload.teacher.name||overload.teacher.fullName||'Assigned teacher';dataCauses.push({id:`teacher-overload:${overload.teacher.id}`,kind:'data',title:`${teacherName} is overloaded`,detail:`Needs ${overload.needed} periods, only ${overload.free} are free. Update this teacher's weekly load or availability in the HOD sheet.`,affectedCount:overload.affectedCount,action:'hod_sheet'});}
 }
 if(roomShortfall&&activeClassrooms.length>plannedRooms&&classroomDemand<=activeClassrooms.length*weekSlots.size){
  const freed=Math.max(0,scheduleIssues.length);
  ruleCauses.push({id:'room-plan',ruleId:'room-plan',title:`Room plan ${minus==null?'all assigned rooms':`n - ${minus}`}`,mode:input.roomPlanMode||'strict',can_ignore:true,kind:'rule',affectedCount:freed,sections:[...new Set(scheduleIssues.flatMap(issue=>(issue.sectionNames||[]).map(name=>sectionLabel(name,row.department_name||''))))],detail:`Needs ${classroomDemand} room periods; the strict plan allows ${plannedRooms} rooms (${roomSupply} room periods). ${activeClassrooms.length} assigned classrooms provide ${activeClassrooms.length*weekSlots.size}.`});
 }else if(roomShortfall){dataCauses.push({id:'room-plan-capacity',kind:'data',title:'Assigned classrooms have too little weekly capacity',detail:`Needs ${classroomDemand} room periods, but ${activeClassrooms.length} assigned classrooms across ${weekSlots.size} periods provide ${activeClassrooms.length*weekSlots.size}; short by ${Math.max(0,classroomDemand-activeClassrooms.length*weekSlots.size)} even when all assigned classrooms are used.`,affectedCount:scheduleIssues.length,action:'room_plan',suggestedRoomPlan:'all_assigned_rooms'});}
 const roomClashes=scheduleIssues.filter(issue=>issue.reasonCode==='room_capacity');
 if(roomClashes.length&&!roomShortfall)dataCauses.push({id:'room-slot-conflict',kind:'data',title:`${roomClashes.length} class blocks have no free assigned classroom`,detail:'The solver placed these blocks before room assignment, but every assigned classroom was occupied for the selected periods. Review the room plan or classroom assignments.',affectedCount:roomClashes.length,action:'room_plan',suggestedRoomPlan:'all_assigned_rooms'});
 const missingLabs=labIssues.filter(issue=>/no lab is assigned/i.test(String(issue.reason||'')));
 if(missingLabs.length)dataCauses.push({id:'lab-room-assignment',kind:'data',title:`${missingLabs.length} lab block(s) have no assigned lab room`,detail:'These courses have no lab venue assigned in the run data. Assign a venue that serves the selected year.',affectedCount:missingLabs.length,action:'rooms_labs'});
 const noCommon=labIssues.filter(issue=>!missingLabs.includes(issue)&&issue.reasonCode==='no_common_slot');
 if(noCommon.length){const teacherNames=[...new Set(noCommon.flatMap(issue=>(issue.teachers||[]).map(teacher=>teacher.name)).filter(Boolean))];dataCauses.push({id:'lab-teacher-availability',kind:'data',title:`${noCommon.length} lab block(s) have no shared teacher start`,detail:`The assigned teachers have no common legal lab start for these blocks${teacherNames.length?`: ${teacherNames.join(', ')}`:''}. Review their availability and assigned lab periods.`,affectedCount:noCommon.length,action:'hod_sheet'});}
 const unresolvedLabs=labIssues.filter(issue=>!missingLabs.includes(issue)&&!noCommon.includes(issue));
 if(unresolvedLabs.length){
  const groups=new Map();for(const issue of unresolvedLabs){const key=String(issue.reason||'No assigned lab room and teacher combination is available at any legal start.');const group=groups.get(key)||{issues:[],starts:0,teachers:new Set(),rooms:new Set(),startLabels:new Set()};group.issues.push(issue);group.starts=Math.max(group.starts,(issue.commonHalfDays||[]).length);for(const teacher of issue.teachers||[])if(teacher.name)group.teachers.add(teacher.name);for(const slot of issue.commonHalfDays||[])group.startLabels.add(`${['','Mon','Tue','Wed','Thu','Fri','Sat'][Number(slot.day)]||`Day ${slot.day}`} P${slot.startPeriod}`);const task=tasks.find(item=>String(item.key)===String(issue.key));for(const id of task?.roomIds||[])group.rooms.add(String(rooms.find(room=>String(room.id)===String(id))?.name||id));groups.set(key,group);}
  for(const [reason,group] of groups){const sections=[...new Set(group.issues.flatMap(issue=>(issue.sectionNames||[]).map(name=>sectionLabel(name,row.department_name||''))))];dataCauses.push({id:`lab-placement-capacity:${dataCauses.length}`,kind:'data',title:`${group.issues.length} lab block(s) have no available assigned lab room`,detail:`${reason} ${group.starts} shared legal start(s) remain${group.startLabels.size?` (${[...group.startLabels].join(', ')})`:''}${group.teachers.size?`; assigned teachers: ${[...group.teachers].join(', ')}`:''}${group.rooms.size?`; assigned lab room(s): ${[...group.rooms].join(', ')}`:''}. Review the lab pool and teacher availability.`,affectedCount:group.issues.length,sections,action:'rooms_labs'});}
 }
 const remainingSchedule=scheduleIssues.filter(issue=>!(roomShortfall&&issue.reasonCode==='schedule_capacity')&&!(dataCauses.some(cause=>cause.id==='room-slot-conflict')&&issue.reasonCode==='room_capacity'));
 if(remainingSchedule.length&&!solverDiagnostic){const sections=[...new Set(remainingSchedule.flatMap(issue=>(issue.sectionNames||[]).map(name=>sectionLabel(name,row.department_name||''))))],teachers=[...new Set(remainingSchedule.flatMap(issue=>(issue.teachers||[]).map(item=>item.name).filter(Boolean)))];dataCauses.push({id:'solver-search',kind:'data',title:`${remainingSchedule.length} class blocks need a scheduling-data review`,detail:`The solver could not place these blocks within the ${Number(row.budget_seconds)||20}-second run. Affected sections: ${sections.join(', ')||'section data unavailable'}${teachers.length?`; assigned teachers: ${teachers.join(', ')}`:''}. Review teacher availability, class grid slots, and room assignments.`,affectedCount:remainingSchedule.length,sections,action:remainingSchedule.some(issue=>issue.reasonCode==='room_capacity')?'room_plan':'hod_sheet'});}
 const storedDiagnosisMs=Math.max(Number(solverDiagnostic?.diagnosisMs)||0,...ruleCauses.map(cause=>Number(cause.diagnosisMs)||0));
 const legacy={unplacedCount:uniqueUnplaced.size,ruleCauses,dataCauses,unplacedBySubject:[...bySubject.values()].map(item=>({subject:item.subject,code:item.code,count:item.taskKeys.size||1,sections:[...item.sections]})),roomPlan:{rule:roomRule,plannedRooms,policyRooms,activeRooms:activeClassrooms.length,collegeSectionCount,selectedSectionCount:classes.length,weeklySlots:weekSlots.size,classroomDemand,roomSupply,shortfall:roomShortfall},diagnosisMs:storedDiagnosisMs||Date.now()-diagnosisStarted};
 const saved=input.solverFailure;
 if(!saved)return legacy;
 return {...legacy,unplacedCount:Number(saved.unplacedCount)||legacy.unplacedCount,ruleCauses:(saved.conflictingRules||[]).map(rule=>({id:rule.id,ruleId:rule.id,title:rule.label,mode:rule.mode||'strict',can_ignore:rule.canIgnore!==false,kind:'rule',detail:rule.message,affectedCount:Number(rule.affectedCount||rule.placesIfPreferred)||0,placesIfPreferred:Number(rule.placesIfPreferred)||0,placesIfIgnored:Number(rule.placesIfIgnored)||0,sections:rule.blocksClasses||rule.sections||[],suggested:Boolean(rule.suggested)})),dataCauses:(saved.dataProblems||[]).map(problem=>({id:problem.id,kind:'data',problemKind:problem.problemKind||null,taskKey:problem.taskKey||null,title:problem.label,detail:problem.message,affectedCount:problem.affectedCount||0,blocksClasses:problem.blocksClasses||problem.sections||[],sections:problem.sections||[],teachers:problem.teachers||[],rooms:problem.rooms||[],candidateStarts:problem.candidateStarts||[],panelData:problem.panelData||null,action:problem.fixAction||'hod_sheet'})),decisionGroups:saved.decisionGroups||saved.diagnosis?.decisionGroups||[],notPlacedGrouped:saved.notPlacedGrouped||[],diagnosisMs:Number(saved.diagnosis?.diagnosisTimeMs)||legacy.diagnosisMs};
}
const mapRun=row=>({
 id:row.id,
 runNumber:Number(row.run_number)||null,
 phase:row.phase||row.status,
 status:row.status,
 scope:row.scope||{},
 budgetSeconds:row.budget_seconds||20,
 elapsedMs:row.elapsed_ms||0,
 solverStages:row.solver_stages||[],
 roomCountSummary:row.room_count_summary||null,
 strictMet:row.strict_met||[],
 preferredBroken:row.preferred_broken||[],
 conflictingRules:row.input_snapshot?.solverFailure?.conflictingRules|| (row.status==='infeasible'?(row.violations||[]):[]),
 dataProblems:row.input_snapshot?.solverFailure?.dataProblems||[],
 decisionGroups:row.input_snapshot?.solverFailure?.decisionGroups||row.input_snapshot?.solverFailure?.diagnosis?.decisionGroups||[],
 notPlacedGrouped:row.input_snapshot?.solverFailure?.notPlacedGrouped||[],
 bestEffortAvailable:row.input_snapshot?.solverFailure?.bestEffortAvailable??Boolean(['failed','infeasible'].includes(row.status)),
 diagnosis:row.input_snapshot?.solverFailure?.diagnosis||null,
 solverFailure:row.input_snapshot?.solverFailure||null,
 suggestions:row.suggestions||[],
 failureDiagnosis:failureDiagnosis(row),
 ruleModes:(row.input_snapshot?.ruleSnapshot||[]).map(rule=>({id:String(rule.id||rule.rule_code),mode:rule.mode||'strict',title:rule.title||rule.rule_code,can_ignore:rule.can_ignore!==false})),
 runOverrides:row.run_overrides||row.input_snapshot?.runOverrides||[],
 appliedFixes:row.input_snapshot?.appliedFixes||[],
 bestDraftId:row.id&&row.best_draft?row.id:null,
 createdAt:row.created_at,
 finishedAt:row.finished_at,
 violations:row.violations||[],
 resultRef:row.result_ref||null
});

async function solverFetch(path,body,timeoutMs=15000){
 if(!env.timetableSolverUrl)fail(503,'The timetable solver service is not configured.');
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
 try{
  const response=await fetch(`${env.timetableSolverUrl}${path}`,{
   method:'POST',
   headers:{'content-type':'application/json',...(env.timetableSolverSecret?{'x-solver-secret':env.timetableSolverSecret}:{})},
   body:JSON.stringify(body),
   signal:controller.signal
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok){
   const detail=data.detail||data.message||`Solver returned HTTP ${response.status}.`;
   console.error(`Timetable solver ${path} returned HTTP ${response.status}:`,detail);
   fail(response.status===401?503:502,`Solver ${path} failed (HTTP ${response.status}): ${typeof detail==='string'?detail:JSON.stringify(detail)}`);
  }
  return data;
 }catch(error){
  if(error.status)throw error;
  throw Object.assign(new Error(error.name==='AbortError'?'Solver request timed out.':'The timetable solver service is unavailable at '+env.timetableSolverUrl+'. Start it (locally: npm run dev:timetable-solver) and click Re-run Pre-check.'),{status:503});
 }finally{clearTimeout(timer);}
}

function halfDayForPeriod(period,lunchAfter=3){return Number(period)<=Number(lunchAfter)?'FN':'AN';}

async function buildRoomGridState(run,draft,db=pool){
 const input=run.input_snapshot||{};
 const events=draft.events||[];
 const assignments=draft.roomAssignments||{};
 const classesById=new Map((input.classes||[]).map(c=>[String(c.id),c]));
 const classrooms=(input.rooms||[]).filter(r=>r.type==='classroom');
 const activeClassrooms=classrooms.filter(r=>r.active!==false);
 const labRooms=(input.rooms||[]).filter(r=>r.type!=='classroom');
 const roomById=new Map((input.rooms||[]).map(r=>[String(r.id),r]));
 const days=[...new Set((input.classes||[]).flatMap(c=>c.days||[1,2,3,4,5,6]).map(Number))].sort((a,b)=>a-b);

 // Query cross-year / other-semester published room bookings & home rooms
 const [publishedBookingsRes,homeRoomRows]=await Promise.all([
  db.query(`select er.classroom_id,e.day_of_week,e.period_start,e.period_end,
     string_agg(distinct x.year_number||' '||x.section_name,', ') sections,
     e.title
    from timetable_schedule_event_rooms er
    join timetable_schedule_events e on e.id=er.event_id
    join timetable_schedule_versions v on v.id=e.version_id
    left join timetable_schedule_event_sections es on es.event_id=e.id
    left join academic_sections x on x.id=es.academic_section_id
    where v.status='published'
      and not (v.department_id=$1 and v.academic_year=$2 and v.semester_number=$3)
    group by er.classroom_id,e.id`,[run.department_id,run.scope.academic_year,run.scope.semester]),
  db.query(`select year_number,section_name,room_id from section_home_rooms where department_id=$1 and academic_year=$2`,[run.department_id,run.scope.academic_year])
 ]);

 const homeBySectionName=new Map(homeRoomRows.rows.map(r=>[`${r.year_number} ${r.section_name}`,r.room_id?String(r.room_id):null]));
 const publishedBySlot=new Map();
 for(const row of publishedBookingsRes.rows){
  const rid=String(row.classroom_id);
  for(let p=Number(row.period_start);p<=Number(row.period_end);p++){
   publishedBySlot.set(`${rid}:${row.day_of_week}:${halfDayForPeriod(p,3)}`,row.sections||row.title||'Published timetable');
  }
 }

 // Derive current classroom half-day assignments: classroomId -> { "day:FN|AN": sectionId }
 const halfDayCells={};
 const sectionClassroomEvents=new Map(); // `${day}:${hd}:${sectionId}` -> [event]
 for(const ev of events){
  if(ev.type==='lab'||['library','counselling'].includes(ev.type)||ev.outsideClassroom)continue;
  const cls=classesById.get(String(ev.classIds?.[0]));
  const hd=halfDayForPeriod(ev.period,cls?.lunchAfter||3);
  for(const cid of ev.classIds||[]){
   const key=`${ev.day}:${hd}:${cid}`;
   if(!sectionClassroomEvents.has(key))sectionClassroomEvents.set(key,[]);
   sectionClassroomEvents.get(key).push(ev);
  }
 }

 // Map current assignments into halfDayCells
 const cellOccupancy=new Map(); // `${day}:${hd}:${rid}` -> [sectionId]
 for(const [key,evs] of sectionClassroomEvents.entries()){
  const [d,hd,cid]=key.split(':');
  const assignedIds=evs.flatMap(ev=>assignments[ev.key]||[ev.roomId]).filter(Boolean).map(String);
  const pickedRoom=assignedIds[0]||null;
  if(pickedRoom){
   halfDayCells[`${pickedRoom}:${d}:${hd}`]=cid;
   const occKey=`${d}:${hd}:${pickedRoom}`;
   if(!cellOccupancy.has(occKey))cellOccupancy.set(occKey,[]);
   cellOccupancy.get(occKey).push(cid);
  }
 }

 // Check half-day clashes & room-count capacity
 const clashes=[];
 for(const [occKey,cids] of cellOccupancy.entries()){
  if(new Set(cids).size>1){
   const [d,hd,rid]=occKey.split(':');
   const rName=roomById.get(rid)?.name||rid;
   clashes.push(`Day ${d} ${hd}: Classroom ${rName} is assigned to multiple sections (${cids.map(c=>classesById.get(c)?.name||c).join(', ')}).`);
  }
 }
 for(const [hdKey,sectionLabel] of publishedBySlot.entries()){
  const [rid,d,hd]=hdKey.split(':');
  if(halfDayCells[hdKey]){
   const rName=roomById.get(rid)?.name||rid;
   clashes.push(`Day ${d} ${hd}: Classroom ${rName} is booked by published ${sectionLabel}.`);
  }
 }

 // Separate lab block rows (NO lab data mixed in classroom grid!)
 const labBlocks=events.filter(ev=>ev.type==='lab').map(ev=>{
  const assigned=assignments[ev.key]||ev.labRoomIds||[ev.roomId].filter(Boolean);
  const task=input.tasks?.find(t=>t.key===ev.key)||{};
  const cls=classesById.get(String(ev.classIds?.[0]));
  return {
   eventKey:ev.key,
   day:ev.day,
   period:ev.period,
   periodCount:ev.periodCount||3,
   halfDay:halfDayForPeriod(ev.period,cls?.lunchAfter||3),
   subjectName:ev.subjectName||task.subjectName||'Lab',
   sectionIds:ev.classIds||[],
   sectionNames:(ev.classIds||[]).map(cid=>classesById.get(String(cid))?.name||cid),
   teacherIds:ev.teacherIds||[],
   secondPersonIds:ev.secondPersonIds||[],
   assignedRoomIds:assigned.map(String),
   assignedRoomNames:assigned.map(id=>roomById.get(String(id))?.name||id),
   allowedRoomGroups:task.roomGroups||[],
   allowedRoomIds:task.roomIds||labRooms.map(r=>r.id)
  };
 });

 return {
  days,
  sections:(input.classes||[]).map(c=>({id:c.id,name:c.name,year:c.year,homeRoomId:homeBySectionName.get(c.name)||null})),
  classrooms:activeClassrooms.map(r=>({id:r.id,name:r.name||r.room_name||r.room_code||r.id,year:r.year,capacity:r.capacity})),
  labRooms:labRooms.filter(r=>r.active!==false).map(r=>({id:r.id,name:r.name||r.room_name||r.room_code||r.id,type:r.type,capacity:r.capacity})),
  halfDayCells,
  publishedBookings:Object.fromEntries(publishedBySlot.entries()),
  labBlocks,
  clashes,
  roomAssignments:assignments
 };
}

async function validateRoomAssignments(run,draft,assignments,db=pool){
 const roomById=new Map((run.input_snapshot.rooms||[]).map(room=>[String(room.id),room])),occupied=new Map();
 for(const event of draft.events||[]){
  const ids=[...new Set((assignments[event.key]||[]).map(String))];
  const needsRoom=!['library','counselling','special'].includes(event.type)&&!event.outsideClassroom;
  if(!ids.length){if(needsRoom)fail(409,`Assign an available room to ${event.subjectName||event.key} before continuing.`);continue;}
  const type=event.type==='lab'?'lab':'classroom';
  if(type==='lab'&&ids.length>2)fail(400,'A lab block can use at most two paired rooms.');
  for(const id of ids){
   const room=roomById.get(id),typeOkay=type==='lab'?['lab','projects_lab'].includes(room?.type):room?.type==='classroom';
   if(!room||!typeOkay||room.active===false)fail(400,`Choose an active ${type} from this timetable setup.`);
   if(room.capacity&&Number(event.batchSize||0)>Number(room.capacity))fail(409,`${room.name||id} does not have enough seats for this section.`);
   const period=Number(event.period),end=period+Number(event.periodCount||1)-1,key=`${event.day}:${id}`;
   const ranges=occupied.get(key)||[];
   if(ranges.some(range=>period<=range.end&&end>=range.start))fail(409,`${room.name||id} is assigned to two events at the same time.`);
   ranges.push({start:period,end});occupied.set(key,ranges);
   if(UUID.test(id)){
    const busy=(await db.query(`select 1 from timetable_schedule_event_rooms er join timetable_schedule_events e on e.id=er.event_id join timetable_schedule_versions v on v.id=e.version_id
     where er.classroom_id=$1 and e.day_of_week=$2 and e.period_start<=$4 and e.period_end>=$3 and v.status='published'
      and not(v.department_id=$5 and v.academic_year=$6 and v.semester_number=$7) limit 1`,[id,Number(event.day),period,end,run.department_id,run.scope.academic_year,run.scope.semester])).rowCount;
    if(busy)fail(409,`${room.name||id} is booked by another published timetable at this time.`);
   }
  }
 }
 // Also run independent half-day & room-count check when solver is configured
 if(env.timetableSolverUrl){
  const check=await solverFetch('/check',{input:run.input_snapshot,events:draft.events||[],roomAssignments:assignments,requireCompleteGrid:false},10000);
  if(!check.ok&&check.hardViolations?.length)fail(409,check.hardViolations[0].message);
 }
 return true;
}

// Dynamic Time Grid / Generation Settings
timetableRunsRouter.get('/generation-settings',async(req,res)=>{
 const {departmentId,academicYear,semester,year}=req.query;
 if(!departmentId||!academicYear||!semester)fail(400,'Choose department, academic year, and semester.');
 await requireDepartment(req,departmentId);
 const rows=(await pool.query(`select year_number,settings,updated_at from generation_settings where department_id=$1 and academic_year=$2 and semester_number=$3 and ($4::int is null or year_number=$4) order by year_number`,[departmentId,academicYear,Number(semester),year?Number(year):null])).rows;
 res.json({settings:rows});
});

timetableRunsRouter.put('/generation-settings',async(req,res)=>{
 coordinatorOnly(req);
 const {departmentId,academicYear,semester,year=2,settings}=req.body||{};
 if(!departmentId||!academicYear||!semester||!settings)fail(400,'Provide departmentId, academicYear, semester, and settings.');
 await requireDepartment(req,departmentId);
 const normalized={
  firstPeriodStart:String(settings.firstPeriodStart||'08:40'),
  periodLength:Math.max(20,Math.min(120,Number(settings.periodLength)||50)),
  periodsPerDay:Math.max(2,Math.min(12,Number(settings.periodsPerDay)||6)),
  lunchAfter:Math.max(1,Math.min(10,Number(settings.lunchAfter)||3)),
  lunchDuration:Math.max(15,Math.min(120,Number(settings.lunchDuration)||50)),
  labBlockPeriods:Math.max(2,Math.min(6,Number(settings.labBlockPeriods)||3)),
  days:Array.isArray(settings.days)&&settings.days.length?settings.days.map(Number):[1,2,3,4,5,6],
  excludedSlots:Array.isArray(settings.excludedSlots)?settings.excludedSlots:[]
 };
 const row=(await pool.query(`insert into generation_settings(department_id,academic_year,semester_number,year_number,settings,updated_by)
  values($1,$2,$3,$4,$5::jsonb,$6)
  on conflict(department_id,academic_year,semester_number,year_number) do update
   set settings=excluded.settings,updated_by=excluded.updated_by,updated_at=now() returning *`,
  [departmentId,academicYear,Number(semester),Number(year),JSON.stringify(normalized),req.user.sub])).rows[0];
 res.json({setting:row});
});

// Generator Context for Step 4 dropdowns (everything read from DB + Batch/Term formula, nothing hard-coded)
timetableRunsRouter.get('/generator-context',async(req,res)=>{
 const {departmentId,academicYear='2026-2027',program='B.Tech',semester,term}=req.query;
 if(!departmentId)fail(400,'Choose a department.');
 if(parseAcademicYearSpan(academicYear)?.span!==1)fail(400,'Enter the calendar academic year (for example, 2026-2027). Batch years are read from the HOD assignment sheet.');
 await requireDepartment(req,departmentId);
 const [allSecRows,allSheetsRes,activeSemRows,settingRows,poolSetting,roomRows]=await Promise.all([
  pool.query(`select id,year_number,semester_number,section_name,academic_year from academic_sections where department_id=$1 order by academic_year desc,year_number,section_name`,[departmentId]),
  pool.query(`select id,program,academic_year,data,updated_at from coordinator_assignment_sheets where department_id=$1 and (program=$2 or program like $2||'%' or $2 like program||'%') order by (program=$2) desc,updated_at desc`,[departmentId,program]),
  pool.query(`select academic_year,year_number,semester_number from timetable_active_semesters where department_id=$1 order by year_number`,[departmentId]),
  pool.query(`select year_number,semester_number,settings from generation_settings where department_id=$1 and academic_year=$2 order by year_number,semester_number`,[departmentId,academicYear]),
  pool.query(`select allow_borrow,room_count_rule from room_pool_settings where id=true`),
  pool.query(`select id,room_code,room_type,capacity,active from classrooms where not coalesce(is_test,false) and (department_id is null or department_id=$1) order by room_code`,[departmentId])
 ]);
 const sectionsInYear=allSecRows.rows.filter(s=>s.academic_year===academicYear ||
  batchYearOfStudy(s.academic_year,academicYear)===Number(s.year_number));
 const inferredTerm=(()=>{
  if(term&&['odd','even'].includes(String(term).toLowerCase()))return String(term).toLowerCase();
  if(semester!=null&&semester!=='')return normalizeTerm(Number(semester));
  const semNums=[...new Set(sectionsInYear.map(s=>Number(s.semester_number)).filter(Boolean))];
  if(semNums.length&&semNums.every(n=>n%2===0))return 'even';
  if(semNums.length&&semNums.every(n=>n%2===1))return 'odd';
  const activeVals=activeSemRows.rows.map(r=>Number(r.semester_number)).filter(Boolean);
  if(activeVals.length&&activeVals.every(n=>n%2===0))return 'even';
  return 'odd';
 })();
 const termParity=inferredTerm==='even'?0:1;
 // Academic sections can be keyed by their cohort year (for example
 // 2024-2028), while the wizard is scoped to a calendar year (2026-2027).
 // Keep sections for the active cohort as well as calendar-year sections.
 const filteredSections=allSecRows.rows.filter(s=>{
  const year=Number(s.year_number);
  return Number(s.semester_number)===activeSemesterFor(year,inferredTerm) &&
   (s.academic_year===academicYear || batchYearOfStudy(s.academic_year,academicYear)===year);
 });
 // If both identifiers exist for the same class, prefer the calendar-year
 // section so current student and attendance links remain the canonical ones.
 const sectionByClass=new Map();
 for(const section of filteredSections){
  const key=`${section.year_number}:${section.semester_number}:${section.section_name}`;
  const current=sectionByClass.get(key);
  if(!current||section.academic_year===academicYear)sectionByClass.set(key,section);
 }
 const activeSections=[...sectionByClass.values()];
 const batchResult=resolveBatchesForTerm({sheets:allSheetsRes.rows,academicYear,term:inferredTerm,sections:activeSections});
 const batchByYear=new Map(batchResult.batches.map(b=>[Number(b.yearOfStudy),b]));
 const enrichedSections=activeSections.map(s=>{
  const b=batchByYear.get(Number(s.year_number));
  return {...s,batchAcademicYear:b?.batchAcademicYear||null,activeSemester:b?.activeSemester||Number(s.semester_number)};
 });
 const availableAcademicYears=[...new Set([...allSecRows.rows.map(r=>r.academic_year),academicYear]
  .filter(value=>parseAcademicYearSpan(value)?.span===1))];
 res.json({
  academicYear,
  term:inferredTerm,
  sections:enrichedSections,
  batches:batchResult.batches.map(({subjects:_,sheetSections:_s,...rest})=>rest),
  activeSemesters:Object.keys(batchResult.activeSemesters).length?batchResult.activeSemesters:Object.fromEntries(activeSemRows.rows.map(r=>[r.year_number,r.semester_number])),
  availableAcademicYears,
  settings:settingRows.rows,
  roomPoolSettings:poolSetting.rows[0]||{allow_borrow:true,room_count_rule:'all_assigned_rooms'},
  rooms:roomRows.rows
 });
});

// Live Pre-check endpoint (Step 4 before Generate)
timetableRunsRouter.post('/precheck',async(req,res)=>{
 const body=req.body||{},departmentId=body.departmentId,academicYear=String(body.academicYear||''),program=String(body.program||'B.Tech'),term=body.term||null,semester=Number(body.semester||(normalizeTerm(term)==='even'?2:1)),years=[...new Set((body.years||[]).map(Number))],sectionIds=[...new Set((body.sections||body.sectionIds||[]).map(String))],roomCountRuleOverride=body.roomCountRule||null;
 await requireDepartment(req,departmentId);
 if(!academicYear||!years.length||!Number.isInteger(semester)||semester<1||semester>8||!sectionIds.length)
  fail(400,'Provide department, academic year, years, term/semester, and selected sections.');
 try{
  const input=await buildTimetableSolverInput({departmentId,program,academicYear,years,term,semester,sectionIds,roomCountRuleOverride});
  const check=applySectionPeriodLedger(await solverFetch('/precheck',input,15000),input);
  res.json({precheck:check,inputSummary:{tasksCount:input.tasks.length,classesCount:input.classes.length,teachersCount:input.teachers.length,roomCountRule:input.roomCountRule,batches:input.batches,term:input.term}});
 }catch(error){
  if(error.status===409){
   return res.json({
    precheck:{
     ok:false,blockingCount:1,warningCount:0,
     checks:[{code:'hod_sheet',title:'HOD Assignment Sheet',severity:'error',fixStep:'HOD Assignment Sheets',fixLabel:'Open HOD Assignment Sheets',ok:false,items:[{ok:false,message:error.message}]}],
     blockers:[{ok:false,message:error.message}],warnings:[]
    }
   });
  }
  throw error;
 }
});

timetableRunsRouter.get('/teacher-availability',async(req,res)=>{
 const {departmentId,academicYear,semester}=req.query;
 if(!departmentId||!academicYear||!semester)fail(400,'Choose department, academic year, and semester.');
 await requireDepartment(req,departmentId);
 const rows=(await pool.query(`select a.id,a.faculty_id,coalesce(f.full_name,u.full_name) teacher,a.availability,a.availability_mode,a.day_period_matrix,a.availability_rule_mode,a.first_period_limit,a.max_periods_per_week,a.updated_at
  from teacher_availability a join faculty f on f.id=a.faculty_id left join users u on u.id=f.user_id where a.department_id=$1 and a.academic_year=$2 and a.semester_number=$3 order by lower(coalesce(f.full_name,u.full_name))`,[departmentId,academicYear,Number(semester)])).rows;
 res.json({availability:rows});
});

timetableRunsRouter.get('/teacher-workload',async(req,res)=>{
 const {departmentId,academicYear,semester}=req.query;
 if(!departmentId||!academicYear||!semester)fail(400,'Choose department, academic year, and semester.');
 await requireDepartment(req,departmentId);
 const [facultyRows,sheet,availabilityRows]=await Promise.all([
  pool.query(`select f.id,coalesce(f.full_name,u.full_name) name from faculty f left join users u on u.id=f.user_id where f.department_id=$1 and f.active order by lower(coalesce(f.full_name,u.full_name))`,[departmentId]),
  pool.query(`select data from coordinator_assignment_sheets where department_id=$1 and academic_year=$2 order by updated_at desc limit 1`,[departmentId,academicYear]),
  pool.query(`select faculty_id,max_periods_per_week from teacher_availability where department_id=$1 and academic_year=$2 and semester_number=$3`,[departmentId,academicYear,Number(semester)])
 ]);
 const loads=new Map(),years=sheet.rows[0]?.data?.years||[];
 for(const year of years)for(const term of year.semesters||[])if(Number(term.semester)===Number(semester))for(const subject of term.subjects||[]){
  const periods=Number(subject.periodsPerWeek??subject.periods_per_week)||0;
  for(const assigned of Object.values(subject.assignments||{})){const ids=Array.isArray(assigned)?assigned:[assigned];for(const id of new Set(ids.filter(Boolean).map(String)))loads.set(id,(loads.get(id)||0)+periods);}
 }
 const availability=new Map(availabilityRows.rows.map(row=>[String(row.faculty_id),row]));
 res.json({workload:facultyRows.rows.map(row=>{const assigned=loads.get(String(row.id))||0,maxPerWeek=Number(availability.get(String(row.id))?.max_periods_per_week)||30;return {facultyId:String(row.id),teacher:row.name,assigned,free:Math.max(0,maxPerWeek-assigned),maxPerWeek};})});
});

timetableRunsRouter.put('/teacher-availability',async(req,res)=>{
 coordinatorOnly(req);
 const {departmentId,academicYear,semester,teacherId,mode='anytime',constraintMode='strict',matrix={},firstPeriodLimit=0,maxPerWeek=30}=req.body||{};
 await requireDepartment(req,departmentId);
 if(!academicYear||!UUID.test(String(teacherId))||!Number.isInteger(Number(semester))||Number(semester)<1||Number(semester)>8)fail(400,'Provide academic year, semester, and a teacher.');
 if(!['anytime','mornings','afternoons','only_these_times','busy_at_these_times','custom'].includes(mode))fail(400,'Choose a supported availability mode.');
 if(!['strict','preferred'].includes(constraintMode))fail(400,'Teacher availability must be Strict or Preferred.');
 if(!matrix||typeof matrix!=='object'||Array.isArray(matrix))fail(400,'Availability matrix must be an object.');
 const grid=Object.entries(matrix);
 if(grid.some(([day,cells])=>!['1','2','3','4','5','6'].includes(day)||!cells||typeof cells!=='object'||Object.entries(cells).some(([period,value])=>!['1','2','3','4','5','6','7','8'].includes(period)||typeof value!=='boolean')))
  fail(400,'Availability must use days 1–6 and valid period keys with true/false cells.');
 const limit=Number(firstPeriodLimit),weekly=Number(maxPerWeek);
 if(!Number.isInteger(limit)||limit<0||limit>6||!Number.isInteger(weekly)||weekly<1||weekly>42)fail(400,'Teacher period limits are outside the supported range.');
 const faculty=(await pool.query('select id from faculty where id=$1 and department_id=$2 and active',[teacherId,departmentId])).rowCount;
 if(!faculty)fail(404,'Teacher not found in this department.');
 const structured={mode,matrix};
 const row=(await pool.query(`insert into teacher_availability(department_id,academic_year,semester_number,faculty_id,availability,availability_mode,day_period_matrix,availability_rule_mode,first_period_limit,max_periods_per_week,updated_by)
 values($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8,$9,$10,$11) on conflict(department_id,academic_year,semester_number,faculty_id) do update set availability=excluded.availability,availability_mode=excluded.availability_mode,day_period_matrix=excluded.day_period_matrix,availability_rule_mode=excluded.availability_rule_mode,first_period_limit=excluded.first_period_limit,max_periods_per_week=excluded.max_periods_per_week,updated_by=excluded.updated_by,updated_at=now() returning *`,
 [departmentId,academicYear,Number(semester),teacherId,JSON.stringify(structured),mode,JSON.stringify(matrix),constraintMode,limit,weekly,req.user.sub])).rows[0];
 res.json({availability:row});
});

timetableRunsRouter.delete('/teacher-availability/:id',async(req,res)=>{
 coordinatorOnly(req);if(!UUID.test(req.params.id))fail(400,'Choose a valid availability ID.');
 const row=(await pool.query('select department_id from teacher_availability where id=$1',[req.params.id])).rows[0];if(!row)fail(404,'Teacher availability not found.');
 await requireDepartment(req,row.department_id);await pool.query('delete from teacher_availability where id=$1',[req.params.id]);res.json({deleted:true});
});

timetableRunsRouter.get('/teacher-requests',async(req,res)=>{
 const {departmentId}=req.query;if(!departmentId)fail(400,'Choose a department.');await requireDepartment(req,departmentId);
 const [generalRows,constraintRows]=await Promise.all([
  pool.query(`select r.*,'general'::text request_source,f.department_id,coalesce(f.full_name,u.full_name) teacher from faculty_requests r join faculty f on f.id=r.faculty_id left join users u on u.id=f.user_id where f.department_id=$1 order by r.created_at desc`,[departmentId]),
  pool.query(`select t.id,t.teacher_id faculty_id,'constraint'::text request_source,t.rule_code kind,coalesce(t.details,t.title) details,t.status,t.reviewer_note,t.reviewed_by,t.created_at,t.department_id,coalesce(f.full_name,u.full_name) teacher from teacher_constraint_requests t join faculty f on f.id=t.teacher_id left join users u on u.id=f.user_id where t.department_id=$1 order by t.created_at desc`,[departmentId])
 ]);
 res.json({requests:[...constraintRows.rows,...generalRows.rows]});
});

timetableRunsRouter.patch('/teacher-requests/:id',async(req,res)=>{
 coordinatorOnly(req);if(!UUID.test(req.params.id))fail(400,'Choose a valid request ID.');
 const status=req.body?.status,note=String(req.body?.note||'');
 if(!['approved','rejected'].includes(status)||note.length>2000)fail(400,'Choose approved or rejected and a note under 2,000 characters.');
 const current=(await pool.query('select f.department_id from faculty_requests r join faculty f on f.id=r.faculty_id where r.id=$1',[req.params.id])).rows[0];
 if(current){
  await requireDepartment(req,current.department_id);
  const row=(await pool.query(`update faculty_requests set status=$2,reviewer_note=$3,reviewed_by=$4 where id=$1 and status='pending' returning *`,[req.params.id,status,note,req.user.sub])).rows[0];
  if(!row)fail(409,'Teacher request was already reviewed.');
  return res.json({request:row});
 }
 const cReq=(await pool.query('select department_id from teacher_constraint_requests where id=$1',[req.params.id])).rows[0];
 if(!cReq)fail(404,'Teacher request not found.');
 await requireDepartment(req,cReq.department_id);
 const updated=(await pool.query(`update teacher_constraint_requests set status=$2,reviewer_note=$3,reviewed_by=$4,reviewed_at=now() where id=$1 and status='pending' returning *`,[req.params.id,status==='approved'?'approved':'rejected',note,req.user.sub])).rows[0];
 if(!updated)fail(409,'Constraint request was already reviewed.');
 res.json({request:updated});
});

timetableRunsRouter.get('/runs',async(req,res)=>{
 const departmentId=req.query.departmentId;if(!departmentId)fail(400,'Choose a department.');await requireDepartment(req,departmentId);
 const rows=(await pool.query(`select r.*,d.name as department_name,
  (select count(*) from timetable_runs earlier where earlier.department_id=r.department_id and (earlier.created_at<r.created_at or (earlier.created_at=r.created_at and earlier.id<=r.id))) as run_number
  from timetable_runs r join departments d on d.id=r.department_id where r.department_id=$1 and ($2::text is null or r.scope->>'academic_year'=$2) order by r.created_at desc limit 50`,[departmentId,req.query.academicYear||null])).rows;
 const needsRoomContext=rows.some(row=>['failed','infeasible'].includes(row.status)&&!row.input_snapshot?.roomCountContext);
 if(needsRoomContext){const term=rows.find(row=>row.scope?.term)?.scope?.term,semesters=term==='even'?[2,4,6,8]:[1,3,5,7],count=(await pool.query(`select count(distinct (year_number,section_name))::int as count from academic_sections where department_id=$1 and year_number between 1 and 4 and semester_number=any($2::int[])`,[departmentId,semesters])).rows[0]?.count;
  for(const row of rows)if(['failed','infeasible'].includes(row.status)&&!row.input_snapshot?.roomCountContext){const selected=(row.input_snapshot?.classes||[]).length;row.input_snapshot={...(row.input_snapshot||{}),roomCountContext:{collegeSectionCount:Math.max(selected,Number(count)||0),selectedSectionCount:selected}};}
 }
 res.json({runs:rows.map(mapRun)});
});

timetableRunsRouter.post('/runs',async(req,res)=>{
 coordinatorOnly(req);
 const body=req.body||{},departmentId=body.departmentId,academicYear=String(body.academicYear||''),program=String(body.program||'B.Tech'),term=body.term||null,semester=Number(body.semester||(normalizeTerm(term)==='even'?2:1)),years=[...new Set((body.years||[]).map(Number))],sectionIds=[...new Set((body.sections||body.sectionIds||[]).map(String))],budget=Number(body.timeBudgetSeconds??body.timeBudget??20),roomCountRuleOverride=body.roomCountRule||null;
 await requireDepartment(req,departmentId);
 if(!academicYear||!years.length||years.some(x=>!Number.isInteger(x)||x<1||x>4)||!Number.isInteger(semester)||semester<1||semester>8||!sectionIds.length||sectionIds.some(x=>!UUID.test(x)))
  fail(400,'Provide department, academic year, years, semester, and selected sections.');
 if(![10,20,60,120,300].includes(budget))fail(400,'Time budget must be 10, 20, 60, 120, or 300 seconds.');
 const input=await buildTimetableSolverInput({departmentId,program,academicYear,years,term,semester,sectionIds,startFromPublished:Boolean(body.startFromPublished),roomCountRuleOverride});
 const check=applySectionPeriodLedger(await solverFetch('/precheck',input,15000),input);
 if(!check.ok){
  const firstProblem=check.blockers?.[0]?.message||'Fix blocking pre-check problems before generating.';
  return res.status(422).json({message:firstProblem,precheck:check});
 }
 const scope={departmentId,program,academic_year:academicYear,years:input.years.map(row=>row.year),term:input.term,semester:input.classes[0].semester,sectionIds:input.classes.map(row=>row.id),startFromPublished:Boolean(body.startFromPublished),roomCountRule:input.roomCountRule};
 const db=await pool.connect();
 try{
  await db.query('begin');
  const row=(await db.query(`insert into timetable_runs(department_id,scope,rule_snapshot,input_snapshot,status,phase,budget_seconds,created_by,strict_met,violations,room_count_summary)
   values($1,$2::jsonb,$3::jsonb,$4::jsonb,'queued','queued',$5,$6,$7::jsonb,$8::jsonb,$9::jsonb) returning *`,
   [departmentId,JSON.stringify(scope),JSON.stringify(input.ruleSnapshot),JSON.stringify(input),budget,req.user.sub,JSON.stringify(check.checks||[]),JSON.stringify(check.warnings||[]),JSON.stringify(check.roomCount||null)])).rows[0];
  await db.query('commit');
  res.status(202).json({run:mapRun(row),precheck:check});
 }catch(error){await db.query('rollback');throw error;}finally{db.release();}
});

timetableRunsRouter.get('/runs/:id',async(req,res)=>res.json({run:mapRun(await runFor(req,req.params.id))}));

timetableRunsRouter.post('/runs/:id/cancel',async(req,res)=>{
 const run=await runFor(req,req.params.id,pool,{write:true});
 if(['done','infeasible','failed','cancelled'].includes(run.status))return res.json({run:mapRun(run),cancelled:false,keepBest:Boolean(run.best_draft)});
 const row=(await pool.query(`update timetable_runs set cancel_requested=true,status=case when status='queued' then 'cancelled' else status end,phase=case when status='queued' then 'cancelled' else phase end,finished_at=case when status='queued' then now() else finished_at end,updated_at=now() where id=$1 returning *`,[run.id])).rows[0];
 await pool.query("insert into timetable_run_audit_log(run_id,actor_id,action) values($1,$2,'cancelled')",[run.id,req.user.sub]);
 res.json({run:mapRun(row),cancelled:true,keepBest:Boolean(row.best_draft)});
});

timetableRunsRouter.get('/runs/:id/suggestions',async(req,res)=>{const row=await runFor(req,req.params.id);res.json({suggestions:row.suggestions||[],conflictingRules:row.violations||[]});});

async function suggestionDecision(req,res,accept){
 coordinatorOnly(req);const id=String(req.params.id);
 if(!UUID.test(id)&&!/^[0-9a-z_-]+$/i.test(id))fail(400,'Choose a valid suggestion ID.');
 const runId=req.body?.runId;if(!runId)fail(400,'Provide runId.');
 const run=await runFor(req,runId,pool,{write:true}),suggestions=run.suggestions||[];
 const suggestion=suggestions.find((item,index)=>String(item.id||item.suggestionId||item.ruleId||index)===id);
 if(!suggestion)fail(404,'Suggestion not found.');
 if(!suggestion.verified)fail(409,'Only a solver-verified suggestion can be accepted.');
 if(accept){
  const snapshot=structuredClone(run.input_snapshot);
  if(suggestion.kind==='raise_limit'||(suggestion.teacherId&&Number.isInteger(Number(suggestion.to)))){
   const teacher=snapshot.teachers.find(item=>String(item.id)===String(suggestion.teacherId));
   if(!teacher)fail(409,'The affected teacher is no longer in this run snapshot.');
   teacher.firstPeriodLimit=Number(suggestion.to);
   if(teacher.firstHourRule)teacher.firstHourRule={...teacher.firstHourRule,limit:Number(suggestion.to)};
  }else if(suggestion.kind==='make_preferred'&&suggestion.ruleId){
   const rule=snapshot.ruleSnapshot?.find(r=>String(r.id||r.rule_code)===String(suggestion.ruleId));
   if(rule){rule.mode='preferred';rule.weight=Math.max(50,Number(rule.weight)||50);}
  }else if(suggestion.kind==='increase_room_capacity'&&suggestion.roomCapacityOverrides&&typeof suggestion.roomCapacityOverrides==='object'){
   snapshot.roomCapacityOverrides={...(snapshot.roomCapacityOverrides||{}),...suggestion.roomCapacityOverrides};
  }else{
   fail(409,'This suggestion type is not supported for acceptance.');
  }
  await pool.query('update timetable_runs set input_snapshot=$2::jsonb,rule_snapshot=$3::jsonb,updated_at=now() where id=$1',[run.id,JSON.stringify(snapshot),JSON.stringify(snapshot.ruleSnapshot||[])]);
 }
 await pool.query("insert into timetable_run_audit_log(run_id,actor_id,action,detail) values($1,$2,$3,$4::jsonb)",[run.id,req.user.sub,accept?'suggestion_accepted':'suggestion_ignored',JSON.stringify({suggestionId:id,suggestion})]);
 res.json({accepted:accept,ignored:!accept,changed:accept,suggestion,requiresRerun:accept});
}
timetableRunsRouter.post('/suggestions/:id/accept',(req,res)=>suggestionDecision(req,res,true));
timetableRunsRouter.post('/suggestions/:id/ignore',(req,res)=>suggestionDecision(req,res,false));

function applyRuleModeToSnapshot(snapshot,ruleId,mode){
 if(['room-plan','room_count_rule'].includes(String(ruleId))){
  snapshot.roomPlanMode=mode;
  let rule=(snapshot.ruleSnapshot||[]).find(item=>['room-plan','room_count_rule'].includes(String(item.id||item.rule_code||item.evaluator_key)));
  if(rule)rule.mode=mode;
  else {rule={id:'room_count_rule',rule_code:'room_count_rule',evaluator_key:'room_count_rule',title:`Room plan ${String(snapshot.roomCountRule||'n_minus_2').replace('n_minus_','n - ')}`,mode,can_ignore:true};snapshot.ruleSnapshot=[...(snapshot.ruleSnapshot||[]),rule];}
  return rule;
 }
 if(String(ruleId).startsWith('pair:')){
  const ids=String(ruleId).slice(5).split('|').filter(Boolean);
  const rules=ids.map(id=>applyRuleModeToSnapshot(snapshot,id,mode));
  return {id:String(ruleId),title:rules.map(item=>item.title||item.rule_code).join(' + '),mode,can_ignore:true};
 }
 const rule=(snapshot.ruleSnapshot||[]).find(item=>String(item.id||item.rule_code)===String(ruleId));
 if(!rule&&String(ruleId).startsWith('teacher_first_hour:')){
  const teacherId=String(ruleId).slice('teacher_first_hour:'.length),teacher=(snapshot.teachers||[]).find(item=>String(item.id)===teacherId);
  if(teacher){teacher.firstHourRule={...(teacher.firstHourRule||{}),ruleId:String(ruleId),key:String(ruleId),label:teacher.firstHourRule?.label||`First-hour limit for ${teacher.name||'teacher'}`,mode};return {id:String(ruleId),title:teacher.firstHourRule.label,mode,can_ignore:true};}
 }
 if(!rule)fail(404,'That rule is not part of this run.');
 rule.mode=mode;
 for(const event of snapshot.fixedEvents||[])if(String(event.rule?.key)===String(ruleId))event.rule.mode=mode;
 for(const teacher of snapshot.teachers||[])if(String(teacher.firstHourRule?.ruleId)===String(ruleId))teacher.firstHourRule.mode=mode;
 return rule;
}

timetableRunsRouter.post('/runs/:id/rule-mode',async(req,res)=>{
 coordinatorOnly(req);
 const {mode,ruleId,saveAsDefault}=req.body||{};
 if(!['strict','preferred','ignored'].includes(mode))fail(400,'Choose Strict, Preferred, or Ignored.');
 const run=await runFor(req,req.params.id,pool,{write:true}),snapshot=structuredClone(run.input_snapshot||{});
 const rule=applyRuleModeToSnapshot(snapshot,ruleId,mode);
 snapshot.runOverrides=[...(snapshot.runOverrides||[]).filter(item=>String(item.ruleId)!==String(ruleId)),{ruleId:String(ruleId),mode,scope:'this_run'}];
 const db=await pool.connect();
 try{
  await db.query('begin');
  if(saveAsDefault&&['room-plan','room_count_rule'].includes(String(ruleId))&&UUID.test(String(rule?.id||''))){
   const saved=await updateRuleWithAudit(db,rule.id,{mode,weight:mode==='preferred'?Math.max(5,Number(rule.weight)||5):rule.weight},req.user.sub,'Changed from failed timetable run.');
   if(!saved)fail(404,'The saved room-count rule no longer exists.');
   snapshot.runOverrides=snapshot.runOverrides.filter(item=>String(item.ruleId)!==String(ruleId));
  }else if(saveAsDefault&&['room-plan','room_count_rule'].includes(String(ruleId))){
   const savedRoomRule=mode==='strict'?String(snapshot.roomCountRule||'n_minus_2'):'all_assigned_rooms';
   await db.query('update room_pool_settings set room_count_rule=$1,updated_at=now(),updated_by=$2 where id=true',[savedRoomRule,req.user.sub]);
   snapshot.roomCountRule=savedRoomRule;snapshot.roomPoolSettings={...(snapshot.roomPoolSettings||{}),roomCountRule:savedRoomRule};snapshot.roomPlanMode=mode;
   snapshot.runOverrides=snapshot.runOverrides.filter(item=>String(item.ruleId)!==String(ruleId));
  }else if(saveAsDefault&&String(ruleId).startsWith('pair:')){
   for(const id of String(ruleId).slice(5).split('|').filter(Boolean)){
    if(!UUID.test(id))fail(409,'A paired cause has no saved rule record to update.');
    const pairedRule=(snapshot.ruleSnapshot||[]).find(item=>String(item.id||item.rule_code)===id);
    const saved=await updateRuleWithAudit(db,id,{mode,weight:mode==='preferred'?Math.max(5,Number(pairedRule?.weight)||5):pairedRule?.weight},req.user.sub,'Changed from failed timetable run.');
    if(!saved)fail(404,'A saved timetable rule no longer exists.');
   }
   snapshot.runOverrides=snapshot.runOverrides.filter(item=>String(item.ruleId)!==String(ruleId));
  }else if(saveAsDefault){
   if(!UUID.test(String(ruleId)))fail(409,'This rule has no saved rule record to update.');
   const saved=await updateRuleWithAudit(db,ruleId,{mode,weight:mode==='preferred'?Math.max(5,Number(rule.weight)||5):rule.weight},req.user.sub,'Changed from failed timetable run.');
   if(!saved)fail(404,'The saved timetable rule no longer exists.');
   snapshot.runOverrides=snapshot.runOverrides.filter(item=>String(item.ruleId)!==String(ruleId));
  }
  const savedScope={...(run.scope||{}),...(saveAsDefault&&['room-plan','room_count_rule'].includes(String(ruleId))?{roomCountRule:snapshot.roomCountRule}:{})};
  const updated=(await db.query('update timetable_runs set input_snapshot=$2::jsonb,rule_snapshot=$3::jsonb,scope=$4::jsonb,updated_at=now() where id=$1 returning *',[run.id,JSON.stringify(snapshot),JSON.stringify(snapshot.ruleSnapshot||[]),JSON.stringify(savedScope)])).rows[0];
  await db.query('commit');
  const updatedRun=mapRun({...updated,department_name:run.department_name,run_number:run.run_number});
  return res.json({savedAsDefault:Boolean(saveAsDefault),mode,runOverrides:snapshot.runOverrides||[],run:updatedRun});
 }catch(error){await db.query('rollback');throw error;}finally{db.release();}
});

timetableRunsRouter.post('/runs/:id/measure-rule-mode',async(req,res)=>{
 coordinatorOnly(req);
 const {mode,ruleId}=req.body||{};
 if(!['preferred','ignored'].includes(mode))fail(400,'Choose Preferred or Ignored to measure its effect.');
 const run=await runFor(req,req.params.id,pool,{write:true}),input=structuredClone(run.input_snapshot||{});
 applyRuleModeToSnapshot(input,ruleId,mode);
 input.timeLimitSeconds=Math.min(3,Number(run.budget_seconds)||20);input.diagnose=false;
 const started=Date.now(),result=await solverFetch('/solve',input,12000),unplaced=(result.notPlaced||[]).length,baseline=Number(failureDiagnosis(run)?.unplacedCount)||0,verified=result.status==='feasible'&&unplaced===0;
 res.json({mode,unplacedCount:unplaced,classesFreed:result.status==='feasible'?Math.max(0,baseline-unplaced):0,elapsedMs:Date.now()-started,verified,preferredBroken:result.preferredBroken||[]});
});

timetableRunsRouter.post('/runs/:id/diagnose-relaxations',async(req,res)=>{
 coordinatorOnly(req);
 const run=await runFor(req,req.params.id,pool),source=structuredClone(run.input_snapshot||{}),runDiagnosis=failureDiagnosis(run),baseline=Number(runDiagnosis?.unplacedCount)||0,prior=source.solverFailure?.diagnosis||{};
 const baselineKeys=[...new Set((run.violations||[]).flatMap(item=>[item.key,item.taskKey,...(item.taskKeys||[])].filter(Boolean).map(String)))];
 if((source.diagnosticWarmStart||[]).length&&baselineKeys.length){
  const pending=new Set(baselineKeys),originalTasks=source.tasks||[],taskByKey=new Map(originalTasks.map(task=>[String(task.key),task])),warm=(source.diagnosticWarmStart||[]).filter(event=>!pending.has(String(event.taskKey))),blocked=[];
  for(const event of warm){const task=taskByKey.get(String(event.taskKey));if(!task)continue;const length=Math.max(1,Number(event.periodCount||task.periodCount)||1),isLab=String(task.type||'').toLowerCase()==='lab',periods=Array.from({length},(_,index)=>Number(event.period)+index);
   for(const period of periods){for(const sectionId of task.classIds||[])blocked.push({sectionId:String(sectionId),day:Number(event.day),period,classroomBlock:!isLab&&!task.outsideClassroom,labGroup:isLab});for(const teacherId of [...(task.teacherIds||[]),...(task.secondPersonIds||[])])blocked.push({teacherId:String(teacherId),day:Number(event.day),period,labGroup:isLab});for(const roomId of [...(event.labRoomIds||[]),...(event.roomId?[event.roomId]:[])])blocked.push({roomId:String(roomId),day:Number(event.day),period});}
  }
  source.blockedSlots=[...(source.blockedSlots||[]),...blocked];source.tasks=originalTasks.filter(task=>pending.has(String(task.key)));source.fixedEvents=(source.fixedEvents||[]).filter(event=>!taskByKey.has(String(event.key))||pending.has(String(event.key)));
 }
 if((source.diagnosticWarmStart||[]).length){const warm=new Map((source.previous||[]).map(item=>[String(item.taskKey),item]));for(const item of source.diagnosticWarmStart)warm.set(String(item.taskKey),item);source.previous=[...warm.values()];}
 source.diagnosticBaselineKeys=baselineKeys;
 const requestedRuleIds=Array.isArray(req.body?.ruleIds)?req.body.ruleIds.map(String):[];
 if(requestedRuleIds.length)source.diagnosticRuleIds=requestedRuleIds;
 source.diagnosticTimeLimitSeconds=20;source.timeLimitSeconds=2;source.diagnose=false;
 const started=Date.now(),measured=await solverFetch('/trial-rules',source,25000),rulesById=new Map((source.ruleSnapshot||[]).map(rule=>[String(rule.id||rule.rule_code),rule]));
 const ruleRecords=new Map();
 for(const rule of source.ruleSnapshot||[])if((rule.mode||'strict')==='strict'&&rule.hard!==true&&rule.can_ignore!==false){const id=String(rule.id||rule.rule_code||'');if(id)ruleRecords.set(id,{id,title:rule.title||rule.rule_code,mode:'strict'});}
 for(const teacher of source.teachers||[]){const rule=teacher.firstHourRule;if(rule&&(rule.mode||'strict')==='strict'){const id=String(rule.ruleId||rule.key||'');if(id)ruleRecords.set(id,{id,title:rule.label||`First-hour limit for ${teacher.name||'teacher'}`,mode:'strict'});}}
 for(const event of source.fixedEvents||[]){const rule=event.rule;if(rule&&(rule.mode||'strict')==='strict'){const id=String(rule.key||`fixed:${event.key}`);ruleRecords.set(id,{id,title:rule.label||`Fixed placement ${event.label||event.key}`,mode:'strict'});}}
 if(runDiagnosis?.ruleCauses?.some(rule=>rule.id==='room-plan'))ruleRecords.set('room-plan',{id:'room-plan',title:`Room plan ${String(source.roomCountRule||'n_minus_2').replace('n_minus_','n - ')}`,mode:'strict'});
 const measuredById=new Map((measured.trials||[]).map(item=>[String(item.id),item]));
 const allTrials=[...ruleRecords.values()].filter(record=>measuredById.has(record.id)).map(record=>{const item=measuredById.get(record.id);
  const rule=rulesById.get(String(item.id)),title=item.title||(item.id==='room-plan'?`Room plan ${String(source.roomCountRule||'n_minus_2').replace('n_minus_','n - ')}`:rule?.title||item.id);
  return {...item,title,mode:rule?.mode||'strict',can_ignore:true,sections:(item.sections||[]).map(name=>sectionLabel(name,run.department_name||''))};
 });
 const previousRows=(source.solverFailure?.conflictingRules||[]).map(rule=>({...rule,id:String(rule.id),title:rule.label||rule.title,classesFreed:Number(rule.placesIfPreferred)||0,ignoredFreed:Number(rule.placesIfIgnored)||0,kind:'rule'}));
 const allById=new Map([...previousRows,...allTrials].map(item=>[String(item.id),item]));
 const productive=[...allById.values()].filter(item=>Number(item.classesFreed)>0||Number(item.ignoredFreed)>0).sort((a,b)=>Math.max(Number(b.classesFreed)||0,Number(b.ignoredFreed)||0)-Math.max(Number(a.classesFreed)||0,Number(a.ignoredFreed)||0));
 const uncheckedIds=(measured.uncheckedRuleIds||[]).map(String),uncheckedRules=uncheckedIds.map(id=>({id,label:ruleRecords.get(id)?.title||rulesById.get(id)?.title||id}));
 const tested=Number(prior.testedStrictRules||0)+(requestedRuleIds.length?Number(measured.tested)||0:Number(measured.tested)||0);
 res.json({tested,totalStrictRules:Number(measured.totalStrictRules)||Number(prior.totalStrictRules)||ruleRecords.size,productive:productive.length,timedOut:Number(prior.timedOut||0)+Number(measured.timedOut||0),analysisIncomplete:Boolean(measured.analysisIncomplete),uncheckedRuleIds:uncheckedIds,uncheckedRules,ruleCauses:productive.map((item,index)=>({...item,kind:'rule',suggested:index===0,detail:`Preferred places ${Number(item.classesFreed)||0} more${Number(item.ignoredFreed)!==Number(item.classesFreed)?`; Ignored places ${Number(item.ignoredFreed)||0} more`:''}.`})),trials:[...(source.solverFailure?.diagnosis?.trials||[]),...allTrials],diagnosisMs:Number(prior.diagnosisTimeMs||0)+Date.now()-started,baselineUnplaced:baseline});
});

timetableRunsRouter.post('/runs/:id/check-row-fix',async(req,res)=>{
 coordinatorOnly(req);
 const {fix}=req.body||{};
 if(!fix||typeof fix!=='object'||!fix.kind)fail(400,'fix.kind is required.');
 const run=await runFor(req,req.params.id,pool,{write:false});
 const snapshot=structuredClone(run.input_snapshot||{});
 const placedEvents=snapshot.solverFailure?.placedEvents||[];
 const result=await solverFetch('/check-row-fix',{payload:{...snapshot,events:placedEvents},fix},8000);
 res.json(result);
});

timetableRunsRouter.post('/runs/:id/apply-fix',async(req,res)=>{
 coordinatorOnly(req);
 const {fix,saveAsDefault=false,rowId='',summary='',fitSlot=null}=req.body||{};
 if(!fix||typeof fix!=='object'||!fix.kind)fail(400,'fix.kind is required.');
 const run=await runFor(req,req.params.id,pool,{write:true});
 const snapshot=structuredClone(run.input_snapshot||{});
 if(!snapshot.baseBeforeFixes){
  snapshot.baseBeforeFixes={
   tasks:structuredClone(snapshot.tasks||[]),
   teachers:structuredClone(snapshot.teachers||[]),
   rooms:structuredClone(snapshot.rooms||[]),
   blockedSlots:structuredClone(snapshot.blockedSlots||[]),
   ruleSnapshot:structuredClone(snapshot.ruleSnapshot||[]),
   roomCountRule:snapshot.roomCountRule||null,
   roomPlanMode:snapshot.roomPlanMode||'strict',
   roomPoolSettings:structuredClone(snapshot.roomPoolSettings||{})
  };
 }
 const existingFixes=(snapshot.appliedFixes||[]).filter(item=>!(rowId&&String(item.rowId)===String(rowId)));
 const appliedRecord={
  fixId:`fix-${Date.now()}-${Math.random().toString(36).slice(2,7)}`,
  rowId:String(rowId||fix.taskKey||fix.teacherId||fix.kind),
  kind:String(fix.kind),
  fix,
  summary:String(summary||fix.kind),
  fitSlot:fitSlot||null,
  saveAsDefault:Boolean(saveAsDefault),
  appliedBy:req.user.sub,
  appliedAt:new Date().toISOString()
 };
 const nextFixes=[...existingFixes,appliedRecord];
 const rebuilt=applyAllFixesToSnapshot(snapshot.baseBeforeFixes,nextFixes.map(item=>item.fix));
 Object.assign(snapshot,{
  tasks:rebuilt.tasks,
  teachers:rebuilt.teachers,
  rooms:rebuilt.rooms,
  blockedSlots:rebuilt.blockedSlots,
  ruleSnapshot:rebuilt.ruleSnapshot,
  roomCountRule:rebuilt.roomCountRule,
  roomPlanMode:rebuilt.roomPlanMode,
  roomPoolSettings:rebuilt.roomPoolSettings,
  appliedFixes:nextFixes
 });

 const db=await pool.connect();
 try{
  await db.query('begin');
  if(saveAsDefault){
   // Save as default through existing coordinator / Rooms & Labs / Teacher Availability / Rules tables.
   // Never modifies HOD assignment rows.
   if(fix.kind==='add_lab_room'&&fix.roomId&&fix.courseCode){
    const courseRow=(await db.query(`select id,program,academic_year,year_of_study,semester,course_code from lab_courses where department_id=$1 and academic_year=$2 and course_code=$3 limit 1`,[run.department_id,run.scope?.academic_year,fix.courseCode])).rows[0];
    if(courseRow){
     await db.query(`insert into lab_course_rooms(course_id,department_id,program,academic_year,year_of_study,semester,course_code,main_lab_id,updated_by)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing`,[courseRow.id,run.department_id,courseRow.program,courseRow.academic_year,courseRow.year_of_study,courseRow.semester,courseRow.course_code,fix.roomId,req.user.sub]);
    }
   }else if((fix.kind==='free_teacher_time'||fix.kind==='raise_teacher_limit')&&fix.teacherId&&UUID.test(String(fix.teacherId))){
    const sem=Number(run.scope?.semester||1);
    const existing=(await db.query(`select id,availability,max_periods_per_week from teacher_availability where department_id=$1 and academic_year=$2 and semester_number=$3 and faculty_id=$4 limit 1`,[run.department_id,run.scope?.academic_year,sem,fix.teacherId])).rows[0];
    const nextMax=fix.kind==='raise_teacher_limit'?Number(fix.newLimit):(existing?.max_periods_per_week||null);
    const nextAvail=structuredClone(existing?.availability||{});
    if(fix.kind==='free_teacher_time'&&Array.isArray(nextAvail.unavailableSlots)){
     const d=Number(fix.day),s=Number(fix.startPeriod),e=Number(fix.endPeriod)||(s+2);
     nextAvail.unavailableSlots=nextAvail.unavailableSlots.filter(slot=>!(Number(slot[0])===d&&Number(slot[1])>=s&&Number(slot[1])<=e));
    }
    if(existing){
     await db.query(`update teacher_availability set availability=$2::jsonb,max_periods_per_week=coalesce($3,max_periods_per_week),updated_at=now(),updated_by=$4 where id=$1`,[existing.id,JSON.stringify(nextAvail),nextMax,req.user.sub]);
    }else{
     await db.query(`insert into teacher_availability(department_id,academic_year,semester_number,faculty_id,availability,max_periods_per_week,updated_by) values($1,$2,$3,$4,$5::jsonb,$6,$7)`,[run.department_id,run.scope?.academic_year,sem,fix.teacherId,JSON.stringify(nextAvail),nextMax,req.user.sub]);
    }
   }else if(fix.kind==='more_start_periods'&&Array.isArray(fix.extraStarts)){
    const labRule=(snapshot.ruleSnapshot||[]).find(r=>String(r.evaluator_key||r.rule_code||'')==='lab_start_slots'&&UUID.test(String(r.id||'')));
    if(labRule){
     await updateRuleWithAudit(db,labRule.id,{params:labRule.params},req.user.sub,'Added lab start periods from failed timetable run.');
    }
   }else if(fix.kind==='add_classroom'&&(fix.useAllAssignedRooms||String(fix.roomId)==='all_assigned_rooms')){
    await db.query('update room_pool_settings set room_count_rule=$1,updated_at=now(),updated_by=$2 where id=true',['all_assigned_rooms',req.user.sub]);
   }
  }
  const savedScope={...(run.scope||{}),...(fix.kind==='add_classroom'&&(fix.useAllAssignedRooms||String(fix.roomId)==='all_assigned_rooms')?{roomCountRule:'all_assigned_rooms'}:{})};
  let updated=(await db.query('update timetable_runs set input_snapshot=$2::jsonb,rule_snapshot=$3::jsonb,scope=$4::jsonb,updated_at=now() where id=$1 returning *',[run.id,JSON.stringify(snapshot),JSON.stringify(snapshot.ruleSnapshot||[]),JSON.stringify(savedScope)])).rows[0];
  try{
   await db.query('savepoint sp_run_overrides');
   updated=(await db.query('update timetable_runs set run_overrides=$2::jsonb where id=$1 returning *',[run.id,JSON.stringify(nextFixes)])).rows[0]||updated;
   await db.query(`insert into timetable_run_fix_audit(run_id,department_id,applied_by,fix_kind,row_id,save_as_default,summary,payload) values($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,[run.id,run.department_id,req.user.sub,appliedRecord.kind,appliedRecord.rowId,appliedRecord.saveAsDefault,appliedRecord.summary,JSON.stringify(fix)]);
   await db.query('release savepoint sp_run_overrides');
  }catch{
   await db.query('rollback to savepoint sp_run_overrides');
  }
  await db.query('commit');
  const updatedRun=mapRun({...updated,department_name:run.department_name,run_number:run.run_number});
  return res.json({appliedFix:appliedRecord,appliedFixes:nextFixes,savedAsDefault:Boolean(saveAsDefault),run:updatedRun});
 }catch(error){await db.query('rollback');throw error;}finally{db.release();}
});

timetableRunsRouter.post('/runs/:id/reset-fixes',async(req,res)=>{
 coordinatorOnly(req);
 const {rowId=null}=req.body||{};
 const run=await runFor(req,req.params.id,pool,{write:true});
 const snapshot=structuredClone(run.input_snapshot||{});
 const remaining=rowId?(snapshot.appliedFixes||[]).filter(item=>String(item.rowId)!==String(rowId)):[];
 if(snapshot.baseBeforeFixes){
  const rebuilt=applyAllFixesToSnapshot(snapshot.baseBeforeFixes,remaining.map(item=>item.fix));
  Object.assign(snapshot,{
   tasks:rebuilt.tasks,
   teachers:rebuilt.teachers,
   rooms:rebuilt.rooms,
   blockedSlots:rebuilt.blockedSlots,
   ruleSnapshot:rebuilt.ruleSnapshot,
   roomCountRule:rebuilt.roomCountRule,
   roomPlanMode:rebuilt.roomPlanMode,
   roomPoolSettings:rebuilt.roomPoolSettings,
   appliedFixes:remaining
  });
 }else{
  snapshot.appliedFixes=remaining;
 }
 const updated=(await pool.query('update timetable_runs set input_snapshot=$2::jsonb,rule_snapshot=$3::jsonb,updated_at=now() where id=$1 returning *',[run.id,JSON.stringify(snapshot),JSON.stringify(snapshot.ruleSnapshot||[])])).rows[0];
 const updatedRun=updated?mapRun({...updated,department_name:run.department_name,run_number:run.run_number}):null;
 res.json({appliedFixes:remaining,run:updatedRun});
});

timetableRunsRouter.post('/runs/:id/rerun',async(req,res)=>{
 coordinatorOnly(req);const source=await runFor(req,req.params.id,pool,{write:true});
 const input=structuredClone(source.input_snapshot||{}),scope={...(source.scope||{})};
 if(['all_assigned_rooms','n_minus_1','n_minus_2','n_minus_3'].includes(req.body?.roomCountRule)){
  input.roomCountRule=req.body.roomCountRule;input.roomPoolSettings={...(input.roomPoolSettings||{}),roomCountRule:req.body.roomCountRule};scope.roomCountRule=req.body.roomCountRule;
 }
 const inserted=(await pool.query(`insert into timetable_runs(department_id,scope,rule_snapshot,input_snapshot,status,phase,budget_seconds,created_by,room_count_summary)
  values($1,$2,$3,$4::jsonb,'queued','queued',$5,$6,$7::jsonb) returning *`,
  [source.department_id,JSON.stringify(scope),JSON.stringify(input.ruleSnapshot||source.rule_snapshot),JSON.stringify(input),source.budget_seconds,req.user.sub,JSON.stringify(source.room_count_summary||null)])).rows[0];
 res.status(202).json({run:mapRun(inserted)});
});

timetableRunsRouter.post('/runs/:id/best-effort',async(req,res)=>{
 coordinatorOnly(req);const source=await runFor(req,req.params.id,pool,{write:true});
 const input={...source.input_snapshot,bestEffort:true};
 const inserted=(await pool.query(`insert into timetable_runs(department_id,scope,rule_snapshot,input_snapshot,status,phase,budget_seconds,created_by,room_count_summary)
  values($1,$2,$3,$4::jsonb,'queued','queued',$5,$6,$7::jsonb) returning *`,
  [source.department_id,JSON.stringify(source.scope),JSON.stringify(source.rule_snapshot),JSON.stringify(input),source.budget_seconds,req.user.sub,JSON.stringify(source.room_count_summary||null)])).rows[0];
 res.status(202).json({run:mapRun(inserted)});
});

async function draftFor(req,runId,db=pool,{write=false}={}){
 const run=await runFor(req,runId,db,{write});
 const draft=(await db.query('select * from timetable_run_drafts where run_id=$1 order by revision desc limit 1',[run.id])).rows[0];
 if(!draft)fail(404,'This run has no feasible draft yet.');
 return {run,draft};
}

timetableRunsRouter.get('/drafts/:id',async(req,res)=>{
 const {run,draft}=await draftFor(req,req.params.id);
 res.json({id:draft.id,runId:run.id,revision:draft.revision,draft:draft.payload,input:run.input_snapshot,scope:run.scope,checkerReport:draft.checker_report||draft.payload.ruleReport||null});
});

timetableRunsRouter.put('/drafts/:id',async(req,res)=>{
 const {run,draft}=await draftFor(req,req.params.id,pool,{write:true});
 const updated=req.body?.draft;if(!updated||!Array.isArray(updated.events))fail(400,'Provide the edited draft events.');
 const check=await solverFetch('/check',{input:run.input_snapshot,events:updated.events,roomAssignments:updated.roomAssignments||draft.payload.roomAssignments,requireCompleteGrid:true},10000);
 if(!check.ok)fail(409,check.hardViolations?.[0]?.message||'Edit violates a hard rule.');
 const merged={...updated,ruleReport:check,strictMet:check.strictMet,preferredBroken:check.preferredBroken};
 const row=(await pool.query('insert into timetable_run_drafts(run_id,revision,payload,checker_report,updated_by) values($1,$2,$3::jsonb,$4::jsonb,$5) returning *',[run.id,draft.revision+1,JSON.stringify(merged),JSON.stringify(check),req.user.sub])).rows[0];
 await pool.query("insert into timetable_run_audit_log(run_id,actor_id,action,detail) values($1,$2,'draft_changed',$3::jsonb)",[run.id,req.user.sub,JSON.stringify({revision:row.revision})]);
 res.json({revision:row.revision,draft:row.payload,checkerReport:check});
});

timetableRunsRouter.post('/drafts/:id/check',async(req,res)=>{
 const {run,draft}=await draftFor(req,req.params.id);
 const events=req.body?.events||draft.payload.events||[];
 const roomAssignments=req.body?.roomAssignments||draft.payload.roomAssignments;
 const result=await solverFetch('/check',{input:run.input_snapshot,events,roomAssignments,requireCompleteGrid:true},10000);
 res.json(result);
});

timetableRunsRouter.post('/drafts/:id/check-move',async(req,res)=>{
 coordinatorOnly(req);
 const {run,draft}=await draftFor(req,req.params.id,pool,{write:Boolean(req.body?.apply)});
 const {taskKey,day,period,swapIfOccupied=true,apply=false}=req.body||{};
 const current=(draft.payload.events||[]).find(event=>String(event.key)===String(taskKey));
 if(!current)fail(404,'The timetable item was not found in this draft.');
 const result=await solverFetch('/check-move',{
  input:run.input_snapshot,
  events:draft.payload.events||[],
  roomAssignments:draft.payload.roomAssignments||{},
  taskKey:String(taskKey),
  day:Number(day),
  period:Number(period),
  swapIfOccupied:Boolean(swapIfOccupied)
 },12000);
 if(apply&&result.allowed&&Array.isArray(result.events)){
  const nextPayload={...draft.payload,events:result.events,ruleReport:result.ruleReport,strictMet:result.ruleReport?.strictMet||[],preferredBroken:result.ruleReport?.preferredBroken||[]};
  const saved=(await pool.query('insert into timetable_run_drafts(run_id,revision,payload,checker_report,updated_by) values($1,$2,$3::jsonb,$4::jsonb,$5) returning revision',[run.id,draft.revision+1,JSON.stringify(nextPayload),JSON.stringify(result.ruleReport||null),req.user.sub])).rows[0];
  await pool.query("insert into timetable_run_audit_log(run_id,actor_id,action,detail) values($1,$2,'draft_changed',$3::jsonb)",[run.id,req.user.sub,JSON.stringify({revision:saved.revision,taskKey,day,period,swappedWith:result.swappedWith||[]})]);
  return res.json({...result,revision:saved.revision,draft:nextPayload});
 }
 res.json(result);
});

timetableRunsRouter.get('/drafts/:id/room-grid',async(req,res)=>{
 const {run,draft}=await draftFor(req,req.params.id);
 const grid=await buildRoomGridState(run,draft.payload);
 res.json(grid);
});

timetableRunsRouter.post('/drafts/:id/rooms/auto-assign',async(req,res)=>{
 coordinatorOnly(req);
 const {run,draft}=await draftFor(req,req.params.id,pool,{write:true});
 const input=run.input_snapshot||{};
 const classesById=new Map((input.classes||[]).map(c=>[String(c.id),c]));
 const activeClassrooms=(input.rooms||[]).filter(r=>r.active!==false&&r.type==='classroom');
 const activeRoomIds=new Set((input.rooms||[]).filter(r=>r.active!==false).map(r=>String(r.id)));
 const homeRows=(await pool.query(`select year_number,section_name,room_id from section_home_rooms where department_id=$1 and academic_year=$2`,[run.department_id,run.scope.academic_year])).rows;
 const homeBySecName=new Map(homeRows.map(r=>[`${r.year_number} ${r.section_name}`,r.room_id?String(r.room_id):null]));
 const pubRes=await pool.query(`select er.classroom_id,e.day_of_week,e.period_start,e.period_end from timetable_schedule_event_rooms er join timetable_schedule_events e on e.id=er.event_id join timetable_schedule_versions v on v.id=e.version_id where v.status='published' and not(v.department_id=$1 and v.academic_year=$2 and v.semester_number=$3)`,[run.department_id,run.scope.academic_year,run.scope.semester]);

 const busyHalfDays=new Map(); // `${day}:${hd}` -> Set(roomId)
 for(const b of pubRes.rows){
  for(let p=Number(b.period_start);p<=Number(b.period_end);p++){
   const k=`${b.day_of_week}:${halfDayForPeriod(p,3)}`;
   if(!busyHalfDays.has(k))busyHalfDays.set(k,new Set());
   busyHalfDays.get(k).add(String(b.classroom_id));
  }
 }
 for(const sl of input.blockedSlots||[]){
  if(sl.roomId){
   const k=`${sl.day}:${halfDayForPeriod(sl.period,3)}`;
   if(!busyHalfDays.has(k))busyHalfDays.set(k,new Set());
   busyHalfDays.get(k).add(String(sl.roomId));
  }
 }

 const roomMap={};
 // 1. Assign exact lab rooms for lab blocks
 for(const ev of draft.payload.events||[]){
  if(ev.type==='lab'){
   const cands=[...new Set([...(ev.labRoomIds||[]),ev.roomId].filter(Boolean).map(String).filter(id=>activeRoomIds.has(id)))];
   if(cands.length)roomMap[ev.key]=cands;
  }
 }

 // 2. Assign per-half-day classrooms to classes needing rooms (home room first -> same year pool -> borrow active room)
 const secHalfDayRoom=new Map(); // `${day}:${hd}:${secId}` -> roomId
 const sectionsByHalfDay=new Map();
 for(const ev of draft.payload.events||[]){
  if(ev.type==='lab'||['library','counselling','special'].includes(ev.type)||ev.outsideClassroom)continue;
  const cid=String(ev.classIds?.[0]);
  const cls=classesById.get(cid);
  const hd=halfDayForPeriod(ev.period,cls?.lunchAfter||3);
  const k=`${ev.day}:${hd}`;
  if(!sectionsByHalfDay.has(k))sectionsByHalfDay.set(k,new Set());
  sectionsByHalfDay.get(k).add(cid);
 }

 for(const [hdKey,secSet] of sectionsByHalfDay.entries()){
  if(!busyHalfDays.has(hdKey))busyHalfDays.set(hdKey,new Set());
  const used=busyHalfDays.get(hdKey);
  const ordered=[...secSet].sort((a,b)=>{
   const ca=classesById.get(a),cb=classesById.get(b);
   const ha=homeBySecName.get(ca?.name)?0:1,hb=homeBySecName.get(cb?.name)?0:1;
   return ha-hb||String(ca?.name).localeCompare(String(cb?.name));
  });
  for(const cid of ordered){
   const cls=classesById.get(cid);
   const homeId=homeBySecName.get(cls?.name);
   const classYear=Number(cls?.year);
   const roomYears=r=>(r.years||[r.year]).map(Number);
   const yearRooms=activeClassrooms.filter(r=>roomYears(r).includes(classYear)).map(r=>r.id);
   const borrowedRooms=input.roomPoolSettings?.allowBorrow!==false?activeClassrooms.filter(r=>roomYears(r).length>0&&!roomYears(r).includes(classYear)).map(r=>r.id):[];
   const poolCandidates=[...(homeId?[homeId]:[]),...yearRooms,...borrowedRooms];
   const picked=poolCandidates.find(rid=>rid&&activeRoomIds.has(rid)&&!used.has(rid));
   if(picked){used.add(picked);secHalfDayRoom.set(`${hdKey}:${cid}`,picked);}
  }
 }

 for(const ev of draft.payload.events||[]){
  if(ev.type==='lab'||['library','counselling','special'].includes(ev.type)||ev.outsideClassroom)continue;
  const cid=String(ev.classIds?.[0]),cls=classesById.get(cid),hd=halfDayForPeriod(ev.period,cls?.lunchAfter||3);
  const picked=secHalfDayRoom.get(`${ev.day}:${hd}:${cid}`)||ev.roomId;
  if(picked)roomMap[ev.key]=[picked];
 }

 await validateRoomAssignments(run,draft.payload,roomMap);
 const payload={...draft.payload,roomAssignments:roomMap};
 const saved=(await pool.query('insert into timetable_run_drafts(run_id,revision,payload,updated_by) values($1,$2,$3::jsonb,$4) returning revision',[run.id,draft.revision+1,JSON.stringify(payload),req.user.sub])).rows[0];
 const grid=await buildRoomGridState(run,payload);
 res.json({revision:saved.revision,roomAssignments:roomMap,...grid});
});

timetableRunsRouter.put('/drafts/:id/rooms',async(req,res)=>{
 coordinatorOnly(req);
 const {run,draft}=await draftFor(req,req.params.id,pool,{write:true});
 const input=run.input_snapshot||{};
 const classesById=new Map((input.classes||[]).map(c=>[String(c.id),c]));
 const allowed=new Set((input.rooms||[]).map(room=>String(room.id)));
 let assignments=req.body?.roomAssignments?{...req.body.roomAssignments}:{...(draft.payload.roomAssignments||{})};

 // Convert halfDayCells matrix (roomId:day:halfDay -> sectionId) + labBlockRooms into event roomAssignments
 if(req.body?.halfDayCells||req.body?.labBlockRooms){
  if(req.body.labBlockRooms){
   for(const [evKey,rIds] of Object.entries(req.body.labBlockRooms))assignments[evKey]=Array.isArray(rIds)?rIds:[rIds].filter(Boolean);
  }
  if(req.body.halfDayCells){
   const secHdToRoom=new Map();
   for(const [cellKey,sectionId] of Object.entries(req.body.halfDayCells)){
    if(!sectionId)continue;
    const [rid,day,hd]=cellKey.split(':');
    if(secHdToRoom.has(`${day}:${hd}:${sectionId}`)){
     const secName=classesById.get(String(sectionId))?.name||sectionId;
     fail(409,`Day ${day} ${hd}: ${secName} cannot be assigned to two classrooms at once.`);
    }
    secHdToRoom.set(`${day}:${hd}:${sectionId}`,rid);
   }
   for(const ev of draft.payload.events||[]){
    if(ev.type==='lab'||['library','counselling','special'].includes(ev.type)||ev.outsideClassroom)continue;
    const cid=String(ev.classIds?.[0]),cls=classesById.get(cid),hd=halfDayForPeriod(ev.period,cls?.lunchAfter||3);
    const picked=secHdToRoom.get(`${ev.day}:${hd}:${cid}`);
    if(picked)assignments[ev.key]=[picked];else delete assignments[ev.key];
   }
  }
 }

 if(!assignments||typeof assignments!=='object')fail(400,'Provide roomAssignments.');
 for(const ids of Object.values(assignments))if(!Array.isArray(ids)||ids.some(id=>!allowed.has(String(id))))fail(400,'A room is outside the run room catalog.');
 await validateRoomAssignments(run,draft.payload,assignments);
 const payload={...draft.payload,roomAssignments:assignments};
 const saved=(await pool.query('insert into timetable_run_drafts(run_id,revision,payload,updated_by) values($1,$2,$3::jsonb,$4) returning revision',[run.id,draft.revision+1,JSON.stringify(payload),req.user.sub])).rows[0];
 const grid=await buildRoomGridState(run,payload);
 res.json({revision:saved.revision,roomAssignments:assignments,...grid});
});

// Publish canonical versioned timetable + signed document + notifications + safe legacy mirror per class
timetableRunsRouter.post('/drafts/:id/publish',async(req,res)=>{
 coordinatorOnly(req);
 const {run,draft}=await draftFor(req,req.params.id,pool,{write:true});
 if(run.status!=='done'&&run.status!=='cancelled')fail(409,'Only a completed feasible run can be published.');
 const scope=run.scope,events=draft.payload.events||[],roomAssignments=draft.payload.roomAssignments||{};
 if(!events.length||draft.payload.notPlaced?.length)fail(409,'A timetable with unplaced items cannot be published.');
 const check=await solverFetch('/check',{input:run.input_snapshot,events,roomAssignments,requireCompleteGrid:true},12000);
 if(!check.ok)fail(409,check.hardViolations?.[0]?.message||'Timetable has unresolved rule clashes.');

 const signedDoc=req.body?.signedDocument;
 if(signedDoc){
  if(!signedDoc.fileName||!signedDoc.contentBase64)fail(400,'Signed document upload needs fileName and contentBase64.');
 }

 const db=await pool.connect();
 try{
  await db.query('begin');
  await db.query('select pg_advisory_xact_lock(hashtext($1))',[`${run.department_id}:${scope.academic_year}:${scope.semester}`]);
  const prior=(await db.query('select coalesce(max(version_number),0)::int n from timetable_schedule_versions where department_id=$1 and academic_year=$2 and semester_number=$3',[run.department_id,scope.academic_year,scope.semester])).rows[0].n;
  await db.query("update timetable_schedule_versions set status='out_of_date',updated_at=now() where department_id=$1 and academic_year=$2 and semester_number=$3 and status='published'",[run.department_id,scope.academic_year,scope.semester]);
  const settingsSnapshot={years:{}};
  for(const year of scope.years||[]){
   const setting=(run.input_snapshot.years||[]).find(row=>Number(row.year)===Number(year))||{};
   settingsSnapshot.years[year]={firstPeriodStart:setting.firstPeriodStart||'08:40',periodLength:Number(setting.periodLength)||50,periodsPerDay:Number(setting.periodsPerDay)||6,lunchAfter:Number(setting.lunchAfter)||3,lunchDuration:Number(setting.lunchDuration)||50,days:setting.days||[1,2,3,4,5,6]};
  }
  await db.query("update timetable set status='draft',updated_at=now() where academic_section_id=any($1::uuid[]) and status='published'",[scope.sectionIds]);
  const versionResult=await db.query(`insert into timetable_schedule_versions(department_id,academic_year,semester_number,version_number,status,solver_input,solver_result,created_by,published_by,published_at,settings_snapshot,run_id,room_count_rule,signed_document_name)
   values($1,$2,$3,$4,'published',$5::jsonb,$6::jsonb,$7,$7,now(),$8::jsonb,$9,$10,$11) returning id,version_number`,
   [run.department_id,scope.academic_year,scope.semester,prior+1,JSON.stringify(run.input_snapshot),JSON.stringify(draft.payload),req.user.sub,JSON.stringify(settingsSnapshot),run.id,run.input_snapshot?.roomCountRule||null,signedDoc?.fileName||null]);
  const v=versionResult.rows[0];

  const classesById=new Map((run.input_snapshot.classes||[]).map(c=>[String(c.id),c]));
  for(const event of events){
   const info=run.input_snapshot.tasks.find(task=>task.key===event.key)||{},start=Number(event.period),end=start+Number(event.periodCount||1)-1;
   const sectionInfo=classesById.get(String((event.classIds||[])[0]))||{};
   const periodSettings=(run.input_snapshot.years||[]).find(item=>Number(item.year)===Number(sectionInfo.year))||{};
   const entryType=event.type==='lab'?'lab':event.type==='library'?'library':event.type==='counselling'?'counselling':['class','theory','elective','continuous'].includes(event.type)?'class':'other';
   const subjectId=info.subjectId||event.subjectId||null;
   const assignedRooms=roomAssignments[event.key]||event.labRoomIds||[event.roomId].filter(Boolean);
   const physicalRooms=assignedRooms.map(String).filter(id=>UUID.test(id));
   const virtualPoolId=assignedRooms.map(String).find(id=>id.startsWith('pool:'))?.split(':')[1]||null;
   const effectiveVenueId=event.labVenueId||virtualPoolId||null;
   let resolvedSubjectId=subjectId;
   if(!resolvedSubjectId&&['class','lab'].includes(entryType)&&(info.subjectCode||event.subjectName)){
    const codeKey=String(info.subjectCode||event.subjectName).trim().slice(0,40);
    const existingSub=(await db.query('select id from subjects where lower(code)=lower($1) limit 1',[codeKey])).rows[0];
    if(existingSub)resolvedSubjectId=existingSub.id;
    else {
     resolvedSubjectId=(await db.query(`insert into subjects(department_id,code,name,faculty_id) values($1,$2,$3,$4) on conflict(code) do update set name=excluded.name returning id`,
      [run.department_id,codeKey,event.subjectName||codeKey,event.teacherIds?.[0]||null])).rows[0]?.id||null;
    }
   }
   const row=(await db.query(`insert into timetable_schedule_events(version_id,event_key,event_type,subject_id,title,day_of_week,period_start,period_end,entry_type,lab_venue_id,room_id,metadata)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) returning id`,
    [v.id,String(event.key),resolvedSubjectId?'class':'fixed',resolvedSubjectId,event.subjectName||info.subjectName||'Special period',event.day,start,end,entryType,effectiveVenueId,physicalRooms[0]||null,
     JSON.stringify({startTime:periodTime(start,periodSettings),endTime:addMinutes(periodTime(end,periodSettings),Number(periodSettings.periodLength)||50),teacherIds:event.teacherIds||[],secondPersonIds:event.secondPersonIds||[],roomIds:assignedRooms,type:event.type,electiveGroup:event.electiveGroup||info.electiveGroup||null,electiveBlockId:event.electiveBlockId||null,electiveBlockName:event.electiveBlockName||null,electiveBlockCode:event.electiveBlockCode||null,electiveCourseCode:event.electiveCourseCode||null,alignmentKey:event.alignmentKey||null})])).rows[0];

   for(const sectionId of event.classIds||[])await db.query('insert into timetable_schedule_event_sections(event_id,academic_section_id) values($1,$2) on conflict do nothing',[row.id,sectionId]);
   for(const teacherId of event.teacherIds||[])await db.query("insert into timetable_schedule_event_staff(event_id,faculty_id,staff_role) values($1,$2,'main') on conflict do nothing",[row.id,teacherId]);
   for(const teacherId of event.secondPersonIds||[])await db.query("insert into timetable_schedule_event_staff(event_id,faculty_id,staff_role) values($1,$2,'assistant') on conflict do nothing",[row.id,teacherId]);
   for(const roomId of physicalRooms){
    await db.query('insert into timetable_schedule_event_rooms(event_id,classroom_id,room_role) values($1,$2,$3) on conflict do nothing',[row.id,roomId,entryType==='lab'?'lab':'classroom']);
    await db.query(`insert into room_assignments(schedule_version_id,event_id,classroom_id,assignment_kind,status,assigned_by) values($1,$2,$3,$4,'published',$5) on conflict do nothing`,[v.id,row.id,roomId,entryType==='lab'?'lab_block':'section_classroom',req.user.sub]);
   }
   if(['class','lab'].includes(entryType)){
    if(!resolvedSubjectId||!event.teacherIds?.[0]||!assignedRooms[0])fail(409,`The ${entryType} event ${event.subjectName||event.key} needs a subject, teacher, and assigned room before it can be published.`);
    if(physicalRooms[0]){
     for(const sectionId of event.classIds||[])await db.query(`insert into timetable(subject_id,faculty_id,classroom_id,academic_section_id,day_of_week,start_time,end_time,academic_year,entry_type,status,published_at,published_by,generated_version_id)
      values($1,$2,$3,$4,$5,$6::time,$7::time,$8,$9,'published',now(),$10,$11)`,[resolvedSubjectId,event.teacherIds[0],physicalRooms[0],sectionId,event.day,periodTime(start,periodSettings),addMinutes(periodTime(end,periodSettings),Number(periodSettings.periodLength)||50),scope.academic_year,entryType,req.user.sub,v.id]);
    }
   }
  }

  if(signedDoc){
   await db.query(`insert into timetable_signed_documents(version_id,department_id,academic_year,semester_number,file_name,mime_type,file_size,content_base64,uploaded_by)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict(version_id) do update set file_name=excluded.file_name,mime_type=excluded.mime_type,file_size=excluded.file_size,content_base64=excluded.content_base64,uploaded_by=excluded.uploaded_by,uploaded_at=now()`,
    [v.id,run.department_id,scope.academic_year,scope.semester,String(signedDoc.fileName),String(signedDoc.mimeType||'application/pdf'),Number(signedDoc.fileSize||Buffer.byteLength(signedDoc.contentBase64,'base64')),String(signedDoc.contentBase64),req.user.sub]);
  }

  await syncTimetableAssignments(db,scope.sectionIds,req.user.sub);
  // Notify affected faculty & students cleanly inside transaction
  const notifyUsers=(await db.query(`
    select distinct user_id from (
     select f.user_id from faculty f where f.id in (
      select distinct unnest(e.metadata->'teacherIds')::text::uuid from timetable_schedule_events e where e.version_id=$1
     ) and f.user_id is not null
     union
     select s.user_id from students s where s.academic_section_id=any($2::uuid[]) and s.user_id is not null
    ) t where user_id is not null`,[v.id,scope.sectionIds])).rows;
  // Fallback if teacherIds json cast is empty: also join event_staff
  const staffUsers=(await db.query(`select distinct f.user_id from timetable_schedule_event_staff st join timetable_schedule_events e on e.id=st.event_id join faculty f on f.id=st.faculty_id where e.version_id=$1 and f.user_id is not null`,[v.id])).rows;
  const studentUsers=(await db.query(`select distinct s.user_id from students s where s.academic_section_id=any($1::uuid[]) and s.user_id is not null`,[scope.sectionIds])).rows;
  const allRecipients=[...new Set([...staffUsers,...studentUsers].map(r=>r.user_id).filter(Boolean))];
  for(const uid of allRecipients){
   await db.query(`insert into notifications(user_id,title,body,type,link) values($1,$2,$3,'timetable','/timetable')`,
    [uid,`New Timetable Published (v${v.version_number})`,`Official timetable for ${scope.academic_year} Semester ${scope.semester} is now live.`]);
  }
  await db.query(`update timetable_runs set result_ref=$2,updated_at=now() where id=$1`,[run.id,v.id]);
  await db.query("insert into timetable_run_audit_log(run_id,actor_id,action,detail) values($1,$2,'published',$3::jsonb)",[run.id,req.user.sub,JSON.stringify({versionId:v.id,versionNumber:v.version_number,notifiedUsers:allRecipients.length})]);
  await db.query('commit');
  res.json({published:true,versionId:v.id,versionNumber:v.version_number,notifiedUsers:allRecipients.length});
 }catch(error){await db.query('rollback');throw error;}finally{db.release();}
});

timetableRunsRouter.get('/versions',async(req,res)=>{
 const {departmentId,academicYear,semester}=req.query;
 if(!departmentId)fail(400,'Choose a department.');
 await requireDepartment(req,departmentId);
 try{
  const rows=(await pool.query(`select v.id,v.department_id,v.academic_year,v.semester_number,v.version_number,v.status,v.published_at,
    nullif(to_jsonb(v)->>'run_id','')::uuid run_id,
    to_jsonb(v)->>'room_count_rule' room_count_rule,
    to_jsonb(v)->>'signed_document_name' signed_document_name,
    (d.id is not null) has_signed_document,d.file_name signed_file_name,d.uploaded_at signed_uploaded_at
    from timetable_schedule_versions v left join timetable_signed_documents d on d.version_id=v.id
    where v.department_id=$1 and ($2::text is null or v.academic_year=$2) and ($3::int is null or v.semester_number=$3)
    order by v.version_number desc limit 30`,[departmentId,academicYear||null,semester?Number(semester):null])).rows;
  res.json({versions:rows});
 }catch(error){
  if(error?.code==='42P01'){
   const rows=(await pool.query(`select id,department_id,academic_year,semester_number,version_number,status,published_at,
     null::uuid run_id,null::text room_count_rule,null::text signed_document_name,
     false has_signed_document,null::text signed_file_name,null::timestamptz signed_uploaded_at
     from timetable_schedule_versions
     where department_id=$1 and ($2::text is null or academic_year=$2) and ($3::int is null or semester_number=$3)
     order by version_number desc limit 30`,[departmentId,academicYear||null,semester?Number(semester):null])).rows;
   return res.json({versions:rows});
  }
  throw error;
 }
});

timetableRunsRouter.post('/versions/:id/signed-document',async(req,res)=>{
 coordinatorOnly(req);
 const {id}=req.params;
 if(!UUID.test(id))fail(400,'Choose a valid version ID.');
 const v=(await pool.query('select id,department_id,academic_year,semester_number from timetable_schedule_versions where id=$1',[id])).rows[0];
 if(!v)fail(404,'Timetable version not found.');
 await requireDepartment(req,v.department_id);
 const {fileName,mimeType='application/pdf',contentBase64,fileSize}=req.body||{};
 if(!fileName||!contentBase64)fail(400,'Provide fileName and contentBase64.');
 const saved=(await pool.query(`insert into timetable_signed_documents(version_id,department_id,academic_year,semester_number,file_name,mime_type,file_size,content_base64,uploaded_by)
  values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict(version_id) do update set file_name=excluded.file_name,mime_type=excluded.mime_type,file_size=excluded.file_size,content_base64=excluded.content_base64,uploaded_by=excluded.uploaded_by,uploaded_at=now() returning id,version_id,file_name,mime_type,file_size,uploaded_at`,
  [v.id,v.department_id,v.academic_year,v.semester_number,String(fileName),String(mimeType),Number(fileSize||Buffer.byteLength(contentBase64,'base64')),String(contentBase64),req.user.sub])).rows[0];
 await pool.query('update timetable_schedule_versions set signed_document_name=$2,updated_at=now() where id=$1',[v.id,String(fileName)]);
 res.json({signedDocument:saved});
});

timetableRunsRouter.get('/versions/:id/signed-document',async(req,res)=>{
 const {id}=req.params;
 if(!UUID.test(id))fail(400,'Choose a valid version ID.');
 const doc=(await pool.query(`select d.*,v.department_id from timetable_signed_documents d join timetable_schedule_versions v on v.id=d.version_id where d.version_id=$1`,[id])).rows[0];
 if(!doc)fail(404,'No signed timetable document uploaded for this version.');
 await requireDepartment(req,doc.department_id);
 const buf=Buffer.from(doc.content_base64,'base64');
 res.type(doc.mime_type||'application/pdf').set('Content-Disposition',`inline; filename="${doc.file_name}"`).send(buf);
});

function periodTime(period,settings={}){const [hour,minute]=String(settings.firstPeriodStart||'08:40').split(':').map(Number),length=Number(settings.periodLength)||50,lunchAfter=Number(settings.lunchAfter)||3,lunch=Number(settings.lunchDuration)||50,start=hour*60+minute+(period-1)*length+(period>lunchAfter?lunch:0);return `${String(Math.floor(start/60)).padStart(2,'0')}:${String(start%60).padStart(2,'0')}`;}
function addMinutes(value,minutes){const [hour,minute]=value.split(':').map(Number),total=hour*60+minute+minutes;return `${String(Math.floor(total/60)).padStart(2,'0')}:${String(total%60).padStart(2,'0')}`;}

timetableRunsRouter.get('/exports',async(req,res)=>{
 const versionId=req.query.versionId;if(!versionId||!UUID.test(String(versionId)))fail(400,'Choose a timetable version to export.');
 const version=(await pool.query('select department_id,academic_year,semester_number,version_number from timetable_schedule_versions where id=$1',[versionId])).rows[0];
 if(!version)fail(404,'Published timetable version not found.');
 await requireDepartment(req,version.department_id);
 let rows=(await pool.query(`select e.id event_id,x.year_number,x.section_name,e.day_of_week,e.period_start,e.period_end,e.entry_type,e.title,coalesce(su.code,'') subject_code,coalesce(string_agg(distinct coalesce(f.full_name,u.full_name),', '),'') faculty,coalesce(string_agg(distinct c.room_code,', '),'') rooms
  from timetable_schedule_events e join timetable_schedule_event_sections es on es.event_id=e.id join academic_sections x on x.id=es.academic_section_id left join subjects su on su.id=e.subject_id left join timetable_schedule_event_staff st on st.event_id=e.id left join faculty f on f.id=st.faculty_id left join users u on u.id=f.user_id left join timetable_schedule_event_rooms er on er.event_id=e.id left join classrooms c on c.id=er.classroom_id
  where e.version_id=$1 group by x.id,e.id,su.code order by x.year_number,x.section_name,e.day_of_week,e.period_start`,[versionId])).rows;
 const view=req.query.view||'section';
 if(!['section','faculty','faculty-load','lab-occupancy'].includes(view))fail(400,'Choose section, faculty, faculty-load, or lab-occupancy export.');
 if(view==='faculty'&&req.query.facultyId){if(!UUID.test(String(req.query.facultyId)))fail(400,'Choose a valid teacher ID.');const ids=(await pool.query('select event_id from timetable_schedule_event_staff st join timetable_schedule_events e on e.id=st.event_id where e.version_id=$1 and st.faculty_id=$2',[versionId,req.query.facultyId])).rows.map(row=>String(row.event_id));rows=rows.filter(row=>ids.includes(String(row.event_id)));}
 if(view==='faculty-load'){rows=(await pool.query(`select f.id faculty_id,coalesce(f.full_name,u.full_name) faculty,sum(e.period_end-e.period_start+1)::int periods,count(distinct e.id)::int events from timetable_schedule_events e join timetable_schedule_event_staff st on st.event_id=e.id join faculty f on f.id=st.faculty_id left join users u on u.id=f.user_id where e.version_id=$1 group by f.id,u.full_name order by faculty`,[versionId])).rows;}
 if(view==='lab-occupancy')rows=rows.filter(row=>row.entry_type==='lab').map(({year_number,section_name,day_of_week,period_start,period_end,rooms,title})=>({year_number,section_name,day_of_week,period_start,period_end,rooms,course:title}));
 const format=req.query.format||'xlsx';
 if(format==='xlsx'){const sheet=XLSX.utils.json_to_sheet(rows),book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,sheet,'Timetable');const bytes=XLSX.write(book,{type:'buffer',bookType:'xlsx'});res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').attachment(`timetable-v${version.version_number}.xlsx`).send(bytes);return;}
 if(format==='pdf'){const pdf=await PDFDocument.create(),font=await pdf.embedFont(StandardFonts.Helvetica);let page=pdf.addPage([842,595]),y=560;page.drawText(`Published Timetable v${version.version_number} (${version.academic_year} Sem ${version.semester_number})`,{x:32,y,size:14,font,color:rgb(0.08,0.25,0.2)});y-=22;for(const row of rows){if(y<35){page=pdf.addPage([842,595]);y=560;}const line=view==='faculty-load'?`${row.faculty} | ${row.periods} periods | ${row.events} events`:`Y${row.year_number} ${row.section_name} | Day ${row.day_of_week} | P${row.period_start}-${row.period_end} | ${row.subject_code||row.title} | ${row.faculty} | ${row.rooms}`;page.drawText(line.slice(0,145),{x:32,y,size:8,font});y-=14;}res.type('application/pdf').attachment(`timetable-v${version.version_number}.pdf`).send(Buffer.from(await pdf.save()));return;}
 fail(400,'format must be xlsx or pdf.');
});
