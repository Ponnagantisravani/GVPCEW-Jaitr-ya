const dayName=day=>['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][day-1]||`day ${day}`;
const eventPeriods=event=>Array.from({length:Number(event.periodCount)||1},(_,index)=>Number(event.period)+index);
const includesId=(list,id)=>Array.isArray(list)&&list.some(value=>String(value)===String(id));

function applies(rule,task,classes){
 const ref=String(rule.scope_ref||''),scope=rule.scope_type;
 if(scope==='teacher'&&!([...task.teacherIds,...(task.secondPersonIds||[])].some(id=>String(id)===ref)))return false;
 if(scope==='section'&&!task.classIds.some(id=>String(id)===ref))return false;
 if(scope==='subject'&&String(task.subjectId)!==ref)return false;
 if(scope==='room'&&!(task.roomIds||[]).some(id=>String(id)===ref))return false;
 return task.classIds.some(id=>{const cls=classes.get(String(id));return (!rule.year_of_study||Number(cls?.year)===Number(rule.year_of_study))&&(!rule.semester||Number(cls?.semester)===Number(rule.semester));});
}

/** Independent validation of solver output against its exact input snapshot. */
export function checkGeneratedTimetable(input,result,{allowBestEffort=false}={}){
 const errors=[],warnings=[],tasks=new Map((input.tasks||[]).map(task=>[String(task.key),task])),events=result?.events;
 if(!Array.isArray(events))return{valid:false,errors:['The solver response has no event list.'],warnings};
 const classes=new Map((input.classes||[]).map(cls=>[String(cls.id),cls]));
 const teachers=new Map((input.teachers||[]).map(teacher=>[String(teacher.id),teacher]));
 const rooms=new Map((input.rooms||[]).map(room=>[String(room.id),room]));
 const eventByKey=new Map();
 for(const event of events){
  const key=String(event.key),task=tasks.get(key);
  if(!task){errors.push(`Unexpected event ${key}.`);continue;}
  if(eventByKey.has(key)){errors.push(`Assignment ${key} appears more than once.`);continue;}
  eventByKey.set(key,event);
  if(Number(event.periodCount)!==Number(task.periodCount)||String(event.subjectId)!==String(task.subjectId)||[...event.classIds||[]].map(String).sort().join('|')!==[...task.classIds||[]].map(String).sort().join('|'))errors.push(`${task.subjectName||key}: event does not match its saved assignment.`);
  if(!Array.isArray(event.teacherIds)||[...event.teacherIds].map(String).sort().join('|')!==[...task.teacherIds].map(String).sort().join('|'))errors.push(`${task.subjectName||key}: assigned teachers changed in the solver result.`);
  if(task.type==='lab'&&(Number(task.periodCount)!==3||(task.teacherIds||[]).length!==3))errors.push(`${task.subjectName||key}: each lab needs one continuous three-period block and exactly one main teacher plus two assistants.`);
  if(!Number.isInteger(Number(event.day))||Number(event.day)<1||Number(event.day)>6||!Number.isInteger(Number(event.period))||Number(event.period)<1)errors.push(`${task.subjectName||key}: invalid day or period.`);
  if(task.fixedDay&&Number(event.day)!==Number(task.fixedDay)||task.fixedPeriod&&Number(event.period)!==Number(task.fixedPeriod))errors.push(`${task.subjectName||key}: the fixed placement moved.`);
  const fixed=(input.fixedEvents||[]).find(item=>String(item.key)===String(task.fixedKey||task.key));
  if(fixed&&(Number(event.day)!==Number(fixed.day)||Number(event.period)!==Number(fixed.period)))errors.push(`${task.subjectName||key}: a saved fixed event moved.`);
 }
 const missing=[...tasks.keys()].filter(key=>!eventByKey.has(key)),unplaced=new Set((result?.notPlaced||[]).map(item=>String(item.key)));
 if(!allowBestEffort&&(missing.length||unplaced.size))errors.push(`Incomplete timetable: ${missing.length||unplaced.size} assignment(s) were not placed.`);
 const occupied=new Map(),byTeacher=new Map(),byRoom=new Map(),bySectionSubjectDay=new Map(),labDaysByTeacher=new Map(),teacherDayLoad=new Map(),teacherWeekLoad=new Map(),teacherFirstLoad=new Map();
 const claim=(map,key,what)=>{if(map.has(key))errors.push(`${what} clash at ${key}.`);else map.set(key,true);};
 for(const event of events){
  const task=tasks.get(String(event.key));if(!task)continue;
  const day=Number(event.day),periods=eventPeriods(event),type=task.type||event.type;
  for(const cid of task.classIds||[]){const cls=classes.get(String(cid));if(!cls){errors.push(`${task.subjectName}: class is missing from the solver snapshot.`);continue;}
   if(!(cls.days||[1,2,3,4,5,6]).map(Number).includes(day)||periods.some(p=>p>Number(cls.periodsPerDay||6)))errors.push(`${cls.name}: ${dayName(day)} placement is outside its working grid.`);
   const lunch=Number(cls.lunchAfter||3);if(periods.length>1&&periods[0]<=lunch&&periods.at(-1)>lunch)errors.push(`${task.subjectName||key}: a continuous block cannot cross lunch.`);
   if(type==='lab'&&(Number(event.period)!==1&&Number(event.period)!==Number(cls.lunchAfter||3)+1||periods.length!==3))errors.push(`${task.subjectName}: lab must be a continuous three-period block starting at the morning or afternoon boundary.`);
   if(type==='lab'&&Array.isArray(task.roomIds)&&task.roomIds.length&&[event.roomId,...(event.labRoomIds||[])].filter(Boolean).some(roomId=>!task.roomIds.map(String).includes(String(roomId))))errors.push(`${task.subjectName}: assigned lab room is outside its configured room pool.`);
   for(const period of periods)claim(occupied,`${cid}/${day}/${period}`,`${cls.name} section`);
   const subjectDay=`${cid}/${String(task.subjectId)}/${day}`;bySectionSubjectDay.set(subjectDay,(bySectionSubjectDay.get(subjectDay)||0)+1);
  }
  for(const tid of [...(task.teacherIds||[]),...(event.secondPersonIds||[])]){
   const teacher=teachers.get(String(tid));if((input.teachers||[]).length&&!teacher)errors.push(`${task.subjectName||key}: assigned teacher ${tid} is missing from the solver snapshot.`);
   for(const period of periods){claim(byTeacher,`${tid}/${day}/${period}`,`Teacher ${tid}`);const availableDays=(teacher?.days||[1,2,3,4,5,6]).map(Number),availableSlots=teacher?.preset==='only'||teacher?.preset==='custom'?teacher.availableSlots:null;
    if(!availableDays.includes(day)||(teacher?.preset==='mornings'&&period>3)||(teacher?.preset==='afternoons'&&period<=3)||(availableSlots&&!availableSlots.some(slot=>Number(slot[0])===day&&Number(slot[1])===period))||(teacher?.unavailableSlots||[]).some(slot=>Number(slot[0])===day&&Number(slot[1])===period))errors.push(`Teacher ${teacher?.name||tid} is unavailable on ${dayName(day)} period ${period}.`);
    const dayKey=`${tid}/${day}`;teacherDayLoad.set(dayKey,(teacherDayLoad.get(dayKey)||0)+1);teacherWeekLoad.set(String(tid),(teacherWeekLoad.get(String(tid))||0)+1);if(period===1)teacherFirstLoad.set(String(tid),(teacherFirstLoad.get(String(tid))||0)+1);
   }
  }
  if(type==='lab')for(const tid of [...(task.teacherIds||[]),...(event.secondPersonIds||[])]){const key=`${tid}/${day}`;labDaysByTeacher.set(key,(labDaysByTeacher.get(key)||0)+1);}
  const usedRooms=[event.roomId,...(event.labRoomIds||[])].filter(Boolean);
  for(const roomId of usedRooms){const room=rooms.get(String(roomId));if((input.rooms||[]).length&&!room)errors.push(`${task.subjectName||key}: room ${roomId} is missing from the solver snapshot.`);else if(room?.active===false)errors.push(`${task.subjectName||key}: inactive room ${room.name||roomId} was selected.`);else if(type==='lab'&&room&&!['lab','projects_lab'].includes(room.type))errors.push(`${task.subjectName||key}: lab placement uses a non-lab room.`);else if(type!=='lab'&&room?.type&&room.type!=='classroom')errors.push(`${task.subjectName||key}: classroom placement uses an incompatible room.`);if(task.roomIds?.length&&!task.roomIds.map(String).includes(String(roomId)))errors.push(`${task.subjectName||key}: room ${room?.name||roomId} is outside its configured room pool.`);if(room?.capacity&&Number(room.capacity)<Number(task.batchSize||0))errors.push(`${task.subjectName||key}: room ${room.name||roomId} is too small for the assigned section.`);for(const period of periods)claim(byRoom,`${roomId}/${day}/${period}`,`Room ${roomId}`);}
  if((input.rooms||[]).length&&type==='lab'&&!usedRooms.length)errors.push(`${task.subjectName||key}: the lab has no assigned active lab room.`);
  if((input.rooms||[]).length&&!['lab','library','counselling','continuous'].includes(type)&&!event.roomId)errors.push(`${task.subjectName||key}: the class has no assigned classroom.`);
 }
 for(const [key,count] of teacherDayLoad){const [teacherId]=key.split('/'),teacher=teachers.get(teacherId);if(count>Number(teacher?.maxPerDay??Infinity))errors.push(`Teacher ${teacher?.name||teacherId} exceeds the daily workload limit.`);}
 for(const [teacherId,count] of teacherWeekLoad){const teacher=teachers.get(teacherId);if(count>Number(teacher?.maxPerWeek??Infinity))errors.push(`Teacher ${teacher?.name||teacherId} exceeds the weekly workload limit.`);if((teacherFirstLoad.get(teacherId)||0)>Number(teacher?.firstPeriodLimit??Infinity))errors.push(`Teacher ${teacher?.name||teacherId} exceeds the first-period limit.`);}
 for(const [key,count] of labDaysByTeacher)if(count>1){const [teacher,day]=key.split('/');errors.push(`Teacher ${teacher} has ${count} lab blocks on ${dayName(Number(day))}; the daily maximum is one.`);}
 for(const rule of input.rules||[]){
  const relevant=[...tasks.values()].filter(task=>applies(rule,task,classes));if(!relevant.length)continue;
  const params=rule.params||{},mode=rule.mode||'strict',fail=(message)=>{(mode==='strict'?errors:warnings).push(message);};
  if(mode==='ignored')continue;
  if(rule.rule_code==='first_hour_caps'){
   const tid=String(rule.scope_ref),first=events.filter(e=>relevant.some(t=>String(t.key)===String(e.key))&&Number(e.period)===1);
   const theory=first.filter(e=>tasks.get(String(e.key))?.type!=='lab').length,labs=first.filter(e=>tasks.get(String(e.key))?.type==='lab').length,total=first.length;
   for(const [key,value] of [['max_theory',theory],['max_lab',labs],['max_total',total]])if(value>Number(params[key]??Infinity))fail(`First-hour cap exceeded for teacher ${tid}: ${key.replace('max_','')} ${value}/${params[key]}.`);
  }
  if(rule.rule_code==='max_morning_labs'){
   const selected=events.filter(e=>relevant.some(t=>String(t.key)===String(e.key))&&Number(e.period)===1&&tasks.get(String(e.key))?.type==='lab').length;
   if(selected>Number(params.max??2))fail(`Teacher ${rule.scope_ref} has ${selected} morning labs; the configured maximum is ${params.max??2}.`);
  }
  if(rule.rule_code==='one_lab_per_day'){
   const teacher=String(rule.scope_ref),limit=Number(params.max||1),daily=new Map();
   for(const event of events.filter(e=>relevant.some(t=>String(t.key)===String(e.key))&&tasks.get(String(e.key))?.type==='lab'))daily.set(Number(event.day),(daily.get(Number(event.day))||0)+1);
   for(const [day,count] of daily)if(count>limit)fail(`Teacher ${teacher} has ${count} labs on ${dayName(day)}; the limit is ${limit}.`);
  }
  if(rule.rule_code==='free_period_after_lab'){
   const teacher=String(rule.scope_ref),rest=Number(params.periods??1),selected=events.filter(e=>relevant.some(t=>String(t.key)===String(e.key))&&tasks.get(String(e.key))?.type==='lab');
   for(const lab of selected){const after=Number(lab.period)+Number(lab.periodCount||1),last=after+rest-1;if(after>Number(classes.get(String(lab.classIds?.[0]))?.periodsPerDay||6))continue;
    if(events.some(event=>event!==lab&&Number(event.day)===Number(lab.day)&&Number(event.period)<last+1&&Number(event.period)+Number(event.periodCount||1)>after&&([...(event.teacherIds||[]),...(event.secondPersonIds||[])].some(id=>String(id)===teacher)||(event.classIds||[]).some(id=>(lab.classIds||[]).some(labId=>String(id)===String(labId))))))fail(`The lab teacher or section has no ${rest}-period rest after a lab on ${dayName(Number(lab.day))}.`);
   }
  }
  if(rule.rule_code==='library_once'){
   const expected=Number(params.periods_per_week??1);
   for(const cid of (rule.scope_type==='section'?[String(rule.scope_ref)]:[...new Set(relevant.flatMap(task=>task.classIds.map(String)))])){
    const libraryTasks=relevant.filter(task=>task.type==='library'&&task.classIds.some(id=>String(id)===cid));
    const actual=events.filter(event=>libraryTasks.some(task=>String(task.key)===String(event.key))).reduce((sum,event)=>sum+Number(event.periodCount||1),0);
    if(actual!==expected)fail(`Section ${classes.get(cid)?.name||cid} has ${actual} library period(s); expected ${expected}.`);
   }
  }
  if(rule.rule_code==='elective_sync'){
   const required=new Set((params.section_ids||[]).map(String)),groups=new Set((params.groups||[]).map(String));
   for(const event of events.filter(item=>relevant.some(task=>String(task.key)===String(item.key))&&tasks.get(String(item.key))?.type==='elective'&&(!groups.size||groups.has(String(tasks.get(String(item.key))?.subjectId)))))
    if(required.size&&![...(event.classIds||[])].map(String).every(id=>required.has(id))||required.size&&[...required].some(id=>!(event.classIds||[]).map(String).includes(id)))fail(`Elective ${tasks.get(String(event.key))?.subjectName||event.key} is not scheduled simultaneously for every selected section.`);
  }
  if(rule.rule_code==='never_first_hour'&&events.some(e=>relevant.some(t=>String(t.key)===String(e.key))&&Number(e.period)===1))fail(`Teacher ${rule.scope_ref} is scheduled in the first period.`);
  if(rule.rule_code==='required_slot')for(const slot of params.slots||[]){const covered=events.some(e=>relevant.some(t=>String(t.key)===String(e.key))&&Number(e.day)===Number(slot.day)&&Number(e.period)<=Number(slot.period)&&Number(e.period)+Number(e.periodCount)-1>=Number(slot.period));if(!covered)fail(`Required placement is missing on ${dayName(Number(slot.day))}, period ${slot.period}.`);}
  if(rule.rule_code==='fixed_slot'&&events.some(e=>relevant.some(t=>String(t.key)===String(e.key))&&String(e.subjectId)===String(params.subject_id)&&(Number(e.day)!==Number(params.day)||Number(e.period)!==Number(params.period))))fail(`Fixed placement for ${params.subject_id} moved.`);
  if(rule.rule_code==='subject_once_per_day')for(const [key,count] of bySectionSubjectDay){
   const [sectionId,subjectId]=key.split('/'),matching=relevant.filter(t=>String(t.subjectId)===subjectId&&t.classIds.some(id=>String(id)===sectionId));if(!matching.length)continue;
   const weekly=matching.reduce((sum,t)=>sum+Number(t.periodCount||1),0),limit=Number(params.max_per_day||1),dailyLimit=params.respect_weekly_count&&weekly<=2?Math.min(1,limit):limit;
   if(count>dailyLimit)(mode==='strict'?errors:warnings).push(`Subject ${subjectId} repeats ${count} times in one section day; limit ${dailyLimit}.`);
  }
  if(rule.rule_code==='availability_window'){
   const tid=String(rule.scope_ref),allowed=params.available_slots||params.availableSlots,days=params.days?.map(Number),unavailable=new Set((params.unavailable_slots||params.unavailableSlots||[]).map(s=>`${s[0]}/${s[1]}`));
   for(const event of events.filter(e=>relevant.some(t=>String(t.key)===String(e.key))))for(const period of eventPeriods(event))if((days&&!days.includes(Number(event.day)))||(allowed&&!allowed.some(s=>Number(s[0])===Number(event.day)&&Number(s[1])===period))||unavailable.has(`${event.day}/${period}`)||params.unavailable_periods?.map(Number).includes(period)||(params.unavailable_periods_by_day?.[event.day]||[]).map(Number).includes(period))fail(`Teacher ${tid} is outside their availability window on ${dayName(Number(event.day))} period ${period}.`);
  }
  if(rule.rule_code==='avoid_slot'&&events.some(e=>relevant.some(t=>String(t.key)===String(e.key))&&Number(e.day)===Number(params.day)&&eventPeriods(e).includes(Number(params.period))&&(!params.subject_code||String(tasks.get(String(e.key))?.subjectCode||'').toLowerCase()===String(params.subject_code).toLowerCase())))fail(`${params.subject_code||'Class'} is placed in an avoided slot.`);
  if(rule.rule_code==='finish_by'){
   const lateDays=new Set(events.filter(e=>relevant.some(t=>String(t.key)===String(e.key))&&Number(e.period)+Number(e.periodCount)-1>Number(params.last_period||12)).map(e=>Number(e.day)));
   for(const event of events.filter(e=>relevant.some(t=>String(t.key)===String(e.key))))if(Number(event.period)+Number(event.periodCount)-1>Number(params.extended_to??params.last_period??12))fail(`Teacher ${rule.scope_ref} exceeds the extended finish time on ${dayName(Number(event.day))}.`);
   if(lateDays.size>Number(params.extended_days||0))(mode==='strict'?errors:warnings).push(`Teacher ${rule.scope_ref} uses ${lateDays.size} late days; the allowance is ${params.extended_days||0}.`);
  }
  if(rule.rule_code==='no_back_to_back'){
   const allowed=new Set((params.allowed_subject_codes||[]).map(value=>String(value).toLowerCase())),badDays=new Set();
   const selected=events.filter(event=>relevant.some(task=>String(task.key)===String(event.key)));
   for(let i=0;i<selected.length;i++)for(let j=i+1;j<selected.length;j++){
    const left=selected[i],right=selected[j];if(Number(left.day)!==Number(right.day))continue;
    const leftTask=tasks.get(String(left.key)),rightTask=tasks.get(String(right.key));
    if(![...(left.teacherIds||[]),...(left.secondPersonIds||[])].some(id=>[...(right.teacherIds||[]),...(right.secondPersonIds||[])].some(other=>String(id)===String(other))))continue;
    if(allowed.has(String(leftTask?.subjectCode||'').toLowerCase())&&allowed.has(String(rightTask?.subjectCode||'').toLowerCase()))continue;
    const leftEnd=Number(left.period)+Number(left.periodCount)-1,rightEnd=Number(right.period)+Number(right.periodCount)-1;
    if(leftEnd+1===Number(right.period)||rightEnd+1===Number(left.period))badDays.add(Number(left.day));
   }
   const permitted=params.exception_days==null?Infinity:Number(params.exception_days);
   if(badDays.size>permitted)fail(`Teacher ${rule.scope_ref} exceeds the ${permitted}-day back-to-back exception allowance.`);
   else if(badDays.size)fail(`Teacher ${rule.scope_ref} has back-to-back classes on ${[...badDays].map(dayName).join(', ')}.`);
  }
  if(rule.rule_code==='weekly_periods_match'&&params.require_full_grid){
   for(const cls of classes.values())if(relevant.some(task=>task.classIds.some(id=>String(id)===String(cls.id)))){
    const assigned=events.filter(event=>event.classIds.some(id=>String(id)===String(cls.id))).reduce((sum,event)=>sum+Number(event.periodCount||1),0),expected=(cls.days||[1,2,3,4,5,6]).length*Number(cls.periodsPerDay||6);
    if(assigned!==expected)(mode==='strict'?errors:warnings).push(`${cls.name} has ${assigned} of ${expected} required weekly periods.`);
   }
  }
 }
 if((missing.length||(result?.notPlaced||[]).length))errors.push(`Incomplete timetable: ${missing.length||result.notPlaced.length} assignment(s) were not placed.`);
 return{valid:errors.length===0,errors:[...new Set(errors)],warnings:[...new Set(warnings)]};
}
