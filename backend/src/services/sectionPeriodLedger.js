const asId=value=>String(value??'');
const positive=value=>Math.max(0,Number(value)||0);

function categoryFor(task,label){
 const type=String(task.type||'theory').toLowerCase();
 if(type==='lab'||type==='laboratory')return 'labs';
 if(type==='elective'||task.electiveBlockId)return 'electives';
 if(type==='soft_skill'||type==='softskills'||/soft\s*skills?/i.test(label))return 'softSkills';
 return 'core';
}

function capacityFor(section){
 const days=new Set((section.days||[1,2,3,4,5,6]).map(Number));
 const perDay=Math.max(0,Number(section.periodsPerDay)||6);
 const excluded=new Set();
 for(const slot of section.excludedSlots||[]){
  const day=Number(Array.isArray(slot)?slot[0]:slot?.day);
  const period=Number(Array.isArray(slot)?slot[1]:slot?.period);
  if(days.has(day)&&period>=1&&period<=perDay)excluded.add(`${day}:${period}`);
 }
 return Math.max(0,days.size*perDay-excluded.size);
}

/** Rebuilds section totals from the exact row ledger shown to the coordinator. */
export function applySectionPeriodLedger(check,input){
 const classes=(input.classes||[]).map(row=>({...row,id:asId(row.id)}));
 const classById=new Map(classes.map(row=>[row.id,row]));
 const counted=new Map(classes.map(row=>[row.id,[]]));
 const excluded=new Map(classes.map(row=>[row.id,[]]));
 const nonCounted=new Map(classes.map(row=>[row.id,0]));
 const seenKeys=new Map(classes.map(row=>[row.id,new Set()]));
 const legacyGroups=new Map();
 const declaredCourseCodes=new Set((input.electiveBlocks||[]).flatMap(block=>(block.courses||[]).map(course=>String(course.code||'').trim().toLowerCase()).filter(Boolean)));
 const addCounted=(sectionId,row)=>counted.get(sectionId)?.push({...row,periods:positive(row.periods)});

 for(const task of input.tasks||[]){
  const label=String(task.subjectName||task.subjectCode||task.key||'Subject');
  const type=String(task.type||'theory').toLowerCase();
  const periods=positive(task.periodCount??1);
  const code=String(task.subjectCode||'').trim().toLowerCase();
  const blockOption=Boolean(task.electiveBlockId)||declaredCourseCodes.has(code);
  const source=blockOption?'elective block option':type==='lab'?'lab block':type==='elective'?'legacy elective row':task.source||'HOD sheet row';
  for(const rawId of task.classIds||[]){
   const sectionId=asId(rawId);
   if(!classById.has(sectionId))continue;
   if(task.countsTowardTotal===false){
    nonCounted.set(sectionId,nonCounted.get(sectionId)+periods);
    excluded.get(sectionId).push({subject:label,type,periods,source:'leftover / non-counting',key:task.key,reason:'countsTowardTotal is false'});
    continue;
   }
   const key=task.key==null?'':String(task.key);
   if(key&&seenKeys.get(sectionId).has(key)){
    excluded.get(sectionId).push({subject:label,type,periods,source:'duplicate data',key,reason:'this task key was already counted for this section'});
    continue;
   }
   if(key)seenKeys.get(sectionId).add(key);
   if(blockOption){
    excluded.get(sectionId).push({subject:label,type,periods,source,key,reason:'the elective block periods are counted once'});
    continue;
   }
   if(type==='elective'&&(task.alignmentKey||task.electiveGroup)){
    const group=String(task.electiveGroup||task.alignmentKey);
    const slot=String(task.alignmentKey||task.key||group);
    const groupKey=`${sectionId}\u0000${group}`;
    let row=legacyGroups.get(groupKey);
    if(!row){row={sectionId,label:String(task.electiveBlockName||task.electiveBlockCode||task.electiveGroup||'Elective block'),type:'elective',source:'legacy aligned elective rows',category:'electives',slots:new Set()};legacyGroups.set(groupKey,row);}
    for(let offset=0;offset<periods;offset++)row.slots.add(`${slot}:${offset}`);
    continue;
   }
   const category=categoryFor(task,label);
   addCounted(sectionId,{subject:label,type,periods,source:task.source||((category==='labs')?'lab block':(category==='electives')?'elective block':'HOD sheet row'),category,key:task.key});
  }
 }

 for(const row of legacyGroups.values())addCounted(row.sectionId,{subject:row.label,type:row.type,periods:row.slots.size,source:row.source,category:row.category});

 const countedBlocks=new Set();
 for(const block of input.electiveBlocks||[]){
  const label=String(block.name||block.code||'Elective block');
  const periods=positive(block.periodsPerWeek);
  const blockId=asId(block.id||block.code||label);
  for(const section of block.sections||[]){
   const sectionId=asId(section.id);
   const pair=`${blockId}\u0000${sectionId}`;
   if(!classById.has(sectionId)||!periods||countedBlocks.has(pair))continue;
   countedBlocks.add(pair);
   addCounted(sectionId,{subject:label,type:'elective',periods,source:'elective block',category:'electives',key:blockId});
  }
 }

 const oldCheck=check.checks||[];
 let totalsCheck=oldCheck.find(item=>item.code==='section_period_totals');
 if(!totalsCheck){totalsCheck={code:'section_period_totals',title:'Section weekly period totals',severity:'error',fixStep:'HOD Assignment Sheets',fixLabel:'Fix in HOD Assignment Sheets',items:[]};oldCheck.push(totalsCheck);}
 totalsCheck.items=classes.map(section=>{
  const id=section.id,rows=counted.get(id)||[];
  const periods=rows.reduce((sum,row)=>sum+positive(row.periods),0);
  const target=Math.max(0,capacityFor(section)-(nonCounted.get(id)||0));
  const breakdown={core:0,labs:0,softSkills:0,electives:0};
  const subjectTotals=new Map();
  for(const row of rows){
   const amount=positive(row.periods),category=row.category||'core';
   breakdown[category]=(breakdown[category]||0)+amount;
   subjectTotals.set(row.subject,(subjectTotals.get(row.subject)||0)+amount);
  }
  const delta=periods-target;
  const categoryText=`core ${breakdown.core} + labs ${breakdown.labs} + soft skills ${breakdown.softSkills} + electives ${breakdown.electives}`;
  const name=String(section.name||id);
  const detail=[...subjectTotals].map(([subject,count])=>`${subject}: ${count}`).join(', ')||'none';
  return {sectionId:id,section:name,periods,target,delta,ok:delta===0,breakdown,countedRows:rows,excludedRows:excluded.get(id)||[],message:delta===0?`${name} has ${periods} = ${categoryText} of ${target} weekly periods.`:`${name} is ${delta>0?'over':'short'} by ${Math.abs(delta)} period(s): has ${periods} = ${categoryText}, grid needs ${target}. Assignment breakdown: ${detail}`};
 });
 totalsCheck.ok=totalsCheck.items.every(row=>row.ok);
 check.checks=oldCheck;
 const blocking=oldCheck.filter(item=>item.ok===false&&item.severity!=='warning').flatMap(item=>(item.items||[]).filter(row=>row&&row.ok===false));
 check.blockers=blocking;
 check.blockingCount=blocking.length;
 check.ok=oldCheck.filter(item=>item.severity!=='warning').every(item=>item.ok!==false);
 return check;
}
