const slotsFor=(start,length)=>Array.from({length},(_,index)=>start+index);
const key=(resource,day,period)=>`${resource}/${day}/${period}`;

function ruleApplies(rule,task,classById){
 const ref=String(rule.scope_ref||''),scope=rule.scope_type;
 if(scope==='teacher'&&!task.teacherIds.some(id=>String(id)===ref))return false;
 if(scope==='section'&&!task.classIds.some(id=>String(id)===ref))return false;
 if(scope==='subject'&&String(task.subjectId)!==ref)return false;
 if(scope==='room'&&!(task.roomIds||[]).some(id=>String(id)===ref))return false;
 return task.classIds.some(id=>{const cls=classById.get(String(id));return (!rule.year_of_study||Number(cls?.year)===Number(rule.year_of_study))&&(!rule.semester||Number(cls?.semester)===Number(rule.semester));});
}

function stableHash(value){let hash=2166136261;for(const char of String(value)){hash^=char.charCodeAt(0);hash=Math.imul(hash,16777619);}return hash>>>0;}

/** Pure JavaScript fallback for local machines whose policy blocks native OR-Tools DLLs. */
export function solveTimetableLocally(payload,{maxMs=8000,restarts=12}={}){
 const started=Date.now(),classes=new Map((payload.classes||[]).map(item=>[String(item.id),item])),teachers=new Map((payload.teachers||[]).map(item=>[String(item.id),item])),rooms=new Map((payload.rooms||[]).filter(item=>item.active!==false).map(item=>[String(item.id),item])),tasks=payload.tasks||[];
 if(!classes.size||!tasks.length)return{status:'infeasible',explanation:'The selected assignment sheet has no classes or teaching assignments.',solveTimeMs:Date.now()-started,events:[],notPlaced:[]};
 let activeState={classes:new Set(),teachers:new Set(),rooms:new Set(),labDays:new Set(),blockDays:new Set(),teacherWeek:new Map(),teacherDay:new Map(),teacherFirst:new Map()};
 const blocked=(payload.blockedSlots||[]).reduce((sets,item)=>{for(const [kind,id] of [['teacher',item.teacherId],['room',item.roomId],['class',item.sectionId]])if(id)sets[kind].add(key(String(id),Number(item.day),Number(item.period)));return sets;},{teacher:new Set(),room:new Set(),class:new Set()});
 const activeRules=(payload.rules||[]).filter(rule=>rule.status==='active'&&rule.mode!=='ignored');
 const teacherFree=(teacher,day,period)=>{
  if(!teacher)return false;
  if(!(teacher.days||[1,2,3,4,5,6]).map(Number).includes(day))return false;
  if(teacher.preset==='mornings'&&period>3||teacher.preset==='afternoons'&&period<=3)return false;
  const selected=teacher.preset==='only'||teacher.preset==='custom'?teacher.availableSlots:null;
  if(selected&&!selected.some(slot=>Number(slot[0])===day&&Number(slot[1])===period))return false;
  if((teacher.unavailableSlots||[]).some(slot=>Number(slot[0])===day&&Number(slot[1])===period))return false;
  return true;
 };
 const roomOptions=task=>{
  if(['lab','continuous','library','counselling'].includes(task.type))return task.type==='lab'?(task.roomIds||[]).map(String).filter(id=>{const room=rooms.get(id);return room&&['lab','projects_lab'].includes(room.type)&&(!room.capacity||Number(room.capacity)>=Number(task.batchSize||0));}):[null];
  const first=classes.get(String(task.classIds?.[0])),configured=(task.roomIds||[]).map(String).filter(id=>rooms.has(id));
  const pool=configured.length?configured:[...rooms.values()].filter(room=>room.type==='classroom'&&(!room.year||Number(room.year)===Number(first?.year))).map(room=>String(room.id));
  const home=String(task.homeRoomId||first?.homeRoomId||'');
  const candidates=[...new Set([...(home&&pool.includes(home)?[home]:[]),...pool])].filter(id=>{const room=rooms.get(id);return !room?.capacity||Number(room.capacity)>=Number(task.batchSize||first?.studentCount||0);});
  return candidates.length?candidates:rooms.size?[]:[null];
 };
 const candidateAllowed=(task,day,period,roomId)=>{
  const length=Number(task.periodCount)||1,periods=slotsFor(period,length),type=task.type;
  for(const classId of task.classIds||[]){const cls=classes.get(String(classId));if(!cls||!(cls.days||[1,2,3,4,5,6]).map(Number).includes(day)||periods.at(-1)>Number(cls.periodsPerDay||6))return false;
   const lunch=Number(cls.lunchAfter||3);if(length>1&&!((period<=lunch&&periods.at(-1)<=lunch)||period>lunch))return false;
   if(type==='lab'&&period!==1&&period!==lunch+1)return false;
   if(periods.some(value=>blocked.class.has(key(String(classId),day,value))||activeState.classes.has(key(String(classId),day,value))))return false;
   if(['lab','continuous'].includes(type)&&activeState.blockDays.has(`${classId}/${day}`))return false;
  }
  const teacherIds=[...(task.teacherIds||[]),...(task.secondPersonIds||[])];
  for(const teacherId of teacherIds){const id=String(teacherId),teacher=teachers.get(id);if(periods.some(value=>!teacherFree(teacher,day,value)||blocked.teacher.has(key(id,day,value))||activeState.teachers.has(key(id,day,value))))return false;
   const daily=activeState.teacherDay.get(`${id}/${day}`)||0,weekly=activeState.teacherWeek.get(id)||0;
   if(daily+length>Number(teacher?.maxPerDay??12)||weekly+length>Number(teacher?.maxPerWeek??60))return false;
   if(period===1&&(activeState.teacherFirst.get(id)||0)>=Math.min(6,Number(teacher?.firstPeriodLimit??6)))return false;
   if(type==='lab'&&activeState.labDays.has(`${id}/${day}`))return false;
  }
  if(roomId&&periods.some(value=>blocked.room.has(key(String(roomId),day,value))||activeState.rooms.has(key(String(roomId),day,value))))return false;
  if(task.fixedDay&&Number(task.fixedDay)!==day||task.fixedPeriod&&Number(task.fixedPeriod)!==period)return false;
  const locked=(payload.lockedCells||[]).filter(slot=>String(slot.taskKey)===String(task.key));
  if(locked.some(slot=>Number(slot.day)!==day||Number(slot.period)!==period))return false;
  for(const fixed of payload.fixedEvents||[])if(String(fixed.key)===String(task.fixedKey||task.key)&&(Number(fixed.day)!==day||Number(fixed.period)!==period))return false;
  for(const rule of activeRules){
   if(rule.mode!=='strict'||rule.scope_type!=='always'||!ruleApplies(rule,task,classes))continue;
   const params=rule.params||{};
   if(['never_first_hour','subject_not_first_hour'].includes(rule.rule_code)&&period===Number(params.period||1))return false;
   if(rule.rule_code==='avoid_slot'&&day===Number(params.day)&&periods.includes(Number(params.period))&&(!params.subject_code||String(params.subject_code).toLowerCase()===String(task.subjectCode||'').toLowerCase()))return false;
   if(rule.rule_code==='fixed_slot'&&String(params.subject_id)===String(task.subjectId)&&(day!==Number(params.day)||period!==Number(params.period)))return false;
   if(rule.rule_code==='finish_by'&&periods.at(-1)>Number(params.extended_to??params.last_period??12))return false;
  }
  return true;
 };
 const rawCandidates=new Map();
 for(const task of tasks){
  const firstClass=classes.get(String(task.classIds?.[0])),maxPeriod=Math.min(...(task.classIds||[]).map(id=>Number(classes.get(String(id))?.periodsPerDay||6))),length=Number(task.periodCount)||1;
  let starts=Array.from({length:Math.max(0,maxPeriod-length+1)},(_,index)=>index+1);
  if(task.type==='lab')starts=[...new Set([1,...(task.classIds||[]).map(id=>Number(classes.get(String(id))?.lunchAfter||3)+1)])];
  if(task.type==='continuous')starts=starts.filter(period=>(task.classIds||[]).every(id=>{const lunch=Number(classes.get(String(id))?.lunchAfter||3),end=period+length-1;return end<=lunch||period>lunch;}));
  if(task.fixedPeriod)starts=[Number(task.fixedPeriod)];
  const days=[...new Set((task.classIds||[]).flatMap(id=>classes.get(String(id))?.days||[1,2,3,4,5,6]).map(Number))].filter(day=>(task.classIds||[]).every(id=>(classes.get(String(id))?.days||[1,2,3,4,5,6]).map(Number).includes(day)));
  const candidateList=[];
  for(const day of days)for(const period of starts)for(const roomId of roomOptions(task))if(candidateAllowed(task,day,period,roomId))candidateList.push({task,day,period,roomId,secondPersonIds:(task.secondPersonIds||[]).map(String)});
  rawCandidates.set(String(task.key),candidateList);
 }
 const unitMap=new Map();
 for(const task of tasks){const unitKey=String(task.alignmentKey||task.key);if(!unitMap.has(unitKey))unitMap.set(unitKey,[]);unitMap.get(unitKey).push(task);}
 const units=[...unitMap.entries()].map(([id,members])=>{
  const positionSets=members.map(task=>new Set((rawCandidates.get(String(task.key))||[]).map(candidate=>`${candidate.day}/${candidate.period}`)));
  const positions=[...(positionSets[0]||[])].filter(position=>positionSets.every(set=>set.has(position)));
  return{id,members,positions,candidateCount:positions.length,priority:members.some(task=>['lab','continuous'].includes(task.type))?0:members.some(task=>task.fixedDay||task.fixedPeriod||(payload.lockedCells||[]).some(lock=>String(lock.taskKey)===String(task.key)))?1:2};
 });
 if(!units.length)return{status:'infeasible',explanation:'No assignments were provided to the local timetable solver.',solveTimeMs:Date.now()-started,events:[],notPlaced:[]};
 let best=[];const deadline=started+Math.max(500,Math.min(15000,maxMs));
 for(let attempt=0;attempt<Math.max(1,restarts)&&Date.now()<deadline;attempt++){
  const state={classes:new Set(),teachers:new Set(),rooms:new Set(),labDays:new Set(),blockDays:new Set(),teacherWeek:new Map(),teacherDay:new Map(),teacherFirst:new Map(),events:[]};
  activeState=state;
  // Place coordinated multi-section blocks before single-section work. They
  // have fewer valid placements because every participating section and the
  // shared teacher must be free at once.
  const order=[...units].sort((a,b)=>a.priority-b.priority||b.members.length-a.members.length||a.candidateCount-b.candidateCount||((stableHash(`${a.id}/${attempt}`)%1000)-(stableHash(`${b.id}/${attempt}`)%1000)));
  for(const unit of order){
   if(Date.now()>deadline)break;
   const positions=unit.positions.map(position=>{const [day,period]=position.split('/').map(Number);return{day,period,sort:stableHash(`${unit.id}/${day}/${period}/${attempt}`)%1000};}).sort((a,b)=>a.sort-b.sort);
   let placedUnit=false;
   for(const position of positions){
    const candidateLists=unit.members.map(task=>(rawCandidates.get(String(task.key))||[]).filter(candidate=>candidate.day===position.day&&candidate.period===position.period).sort((a,b)=>stableHash(`${task.key}/${a.roomId}/${attempt}`)%1000-stableHash(`${task.key}/${b.roomId}/${attempt}`)%1000));
    const pending=[];
    const assignMember=index=>{
     if(index===unit.members.length)return true;
     for(const candidate of candidateLists[index]){
      if(!candidateAllowed(candidate.task,candidate.day,candidate.period,candidate.roomId))continue;
      const task=candidate.task,length=Number(task.periodCount)||1,periods=slotsFor(candidate.period,length),teacherIds=[...(task.teacherIds||[]),...(candidate.secondPersonIds||[])].map(String),claimKeys=[];
      for(const classId of task.classIds||[])for(const period of periods){const k=key(String(classId),candidate.day,period);state.classes.add(k);claimKeys.push(['classes',k]);}
      for(const teacherId of teacherIds)for(const period of periods){const k=key(teacherId,candidate.day,period);state.teachers.add(k);claimKeys.push(['teachers',k]);}
      if(candidate.roomId)for(const period of periods){const k=key(String(candidate.roomId),candidate.day,period);state.rooms.add(k);claimKeys.push(['rooms',k]);}
      for(const teacherId of teacherIds){const week=state.teacherWeek.get(teacherId)||0,dayKey=`${teacherId}/${candidate.day}`,daily=state.teacherDay.get(dayKey)||0;state.teacherWeek.set(teacherId,week+length);state.teacherDay.set(dayKey,daily+length);claimKeys.push(['teacherWeek',teacherId,week],['teacherDay',dayKey,daily]);if(candidate.period===1){const count=state.teacherFirst.get(teacherId)||0;state.teacherFirst.set(teacherId,count+1);claimKeys.push(['teacherFirst',teacherId,count]);}}
      for(const classId of task.classIds||[])if(['lab','continuous'].includes(task.type)){const k=`${classId}/${candidate.day}`;state.blockDays.add(k);claimKeys.push(['blockDays',k]);}
      if(task.type==='lab')for(const teacherId of teacherIds){const k=`${teacherId}/${candidate.day}`;state.labDays.add(k);claimKeys.push(['labDays',k]);}
      const firstClass=classes.get(String(task.classIds?.[0]));
      const venue=(payload.labVenues||[]).find(item=>item.active!==false&&(item.roomIds||[]).map(String).includes(String(candidate.roomId))&&(!(item.years||[]).length||(item.years||[]).includes(Number(firstClass?.year)))&&(!(item.subjectCodes||[]).length||item.subjectCodes.includes(task.subjectCode)));
      const event={key:task.key,classIds:task.classIds,subjectId:task.subjectId??null,subjectName:task.subjectName,subjectCode:task.subjectCode,type:task.type||'theory',teacherIds:task.teacherIds||[],secondPersonIds:candidate.secondPersonIds,day:candidate.day,period:candidate.period,periodCount:length,roomId:candidate.roomId||null,labRoomIds:[],labVenueId:venue?.id||null,batchSize:task.batchSize,alignmentKey:task.alignmentKey||''};
      state.events.push(event);pending.push({event,claimKeys});
      if(assignMember(index+1))return true;
      pending.pop();state.events.pop();
      for(const [kind,k,old] of claimKeys.reverse()){
       if(kind==='classes')state.classes.delete(k);else if(kind==='teachers')state.teachers.delete(k);else if(kind==='rooms')state.rooms.delete(k);else if(kind==='blockDays')state.blockDays.delete(k);else if(kind==='labDays')state.labDays.delete(k);else if(kind==='teacherWeek'||kind==='teacherDay'||kind==='teacherFirst'){const map=state[kind];old?map.set(k,old):map.delete(k);}
      }
     }
     return false;
    };
    if(assignMember(0)){placedUnit=true;break;}
   }
   if(!placedUnit)continue;
  }
  if(state.events.length>best.length)best=state.events.map(event=>({...event}));
  if(best.length===tasks.length)break;
 }
 const placedKeys=new Set(best.map(event=>String(event.key))),notPlaced=tasks.filter(task=>!placedKeys.has(String(task.key))).map(task=>({key:task.key,subjectName:task.subjectName,subjectCode:task.subjectCode,classIds:task.classIds||[],sectionNames:(task.classIds||[]).map(id=>classes.get(String(id))?.name||String(id)),teacherIds:task.teacherIds||[],reason:(rawCandidates.get(String(task.key))||[]).length?'No available slot remained after accounting for section, teacher, room, and workload conflicts.':'No slot matches the configured working days, teacher availability, room pool, and block length.',reasonCode:task.type==='lab'?'no_common_slot':(rawCandidates.get(String(task.key))||[]).length?'schedule_capacity':'no_available_slot',suggestions:task.type==='lab'?['timings','assistant','lab']:['availability','weekly_limit','schedule_window']}));
 if(!best.length)return{status:'infeasible',explanation:'The local solver could not place any assignment in the available timetable grid. Check teacher availability, working hours, and room assignments.',solveTimeMs:Date.now()-started,events:[],notPlaced};
 return{status:'feasible',bestEffort:true,solveTimeMs:Date.now()-started,events:best,notPlaced,warnings:[],localSolver:true,objective:0};
}
