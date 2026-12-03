export const weekDays=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
export const clock=value=>String(value||'').slice(0,5);
const addMinutes=(value,minutes)=>{const [hours,mins]=clock(value||'08:40').split(':').map(Number);const total=hours*60+mins+minutes;return `${String(Math.floor(total/60)%24).padStart(2,'0')}:${String(total%60).padStart(2,'0')}:00`;};
export function configuredLunchRows(section){
 if(!section)return [];
 const settingsDays=Array.isArray(section.working_days)?section.working_days.map(Number):[1,2,3,4,5,6];
 const first=section.first_period_start||'08:40',length=Number(section.period_length)||50,after=Number(section.lunch_after??3),duration=Number(section.lunch_duration)||50;
 const start=addMinutes(first,length*after),end=addMinutes(start,duration);
 return settingsDays.map(day=>({id:`configured-lunch-${section.section_id}-${day}`,section_id:section.section_id,day_of_week:day,start_time:start,end_time:end,subject:'Lunch',code:'Lunch',faculty:'',classroom:'',entry_type:'break'}));
}
export function sourceEntries(document,section){
 const payload=document?.payload;
 if(!payload?.sourceSection?.entries?.length)return [];
 return payload.sourceSection.entries.map((entry,index)=>({...section,id:`source-${index}`,
  day_of_week:entry.dayOfWeek,start_time:entry.startTime,end_time:entry.endTime,
  subject:entry.rawEntry,code:(entry.alternatives||[]).map(a=>a.subjectLabel).join(' / '),
  faculty:(entry.alternatives||[]).flatMap(a=>a.legendFaculty||[]).join(' / '),
  classroom:entry.room,entry_type:entry.isBreak?'break':entry.entryType}));
}
export function timetablePeriods(rows,referenceRows=[]){
 const boundaries=[...new Set([...rows,...referenceRows].flatMap(row=>[clock(row.start_time),clock(row.end_time)]).filter(Boolean))].sort();
 return boundaries.slice(0,-1).map((start,index)=>{const end=boundaries[index+1];return {start,end,lunch:[...rows,...referenceRows].some(row=>row.entry_type==='break'&&clock(row.start_time)<end&&clock(row.end_time)>start)};});
}
export function dayCells(rows,day,periods){
 const today=rows.filter(row=>Number(row.day_of_week)===day);
 const cells=[];
 for(let i=0;i<periods.length;i++){
  const period=periods[i];
  const entries=today.filter(row=>clock(row.start_time)<period.end&&clock(row.end_time)>period.start);
  let span=1;
  // Merge only while the same records occupy each consecutive interval.
  while(entries.length&&i+span<periods.length){
   const next=periods[i+span];
   const matches=today.filter(row=>clock(row.start_time)<next.end&&clock(row.end_time)>next.start);
   if(matches.length!==entries.length||!matches.every(row=>entries.includes(row)))break;
   span++;
  }
  cells.push({start:period.start,span,entries});i+=span-1;
 }
 return cells;
}
