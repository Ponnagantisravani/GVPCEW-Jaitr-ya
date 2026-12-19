export function timetableScope(sections,selectedIds){
 const selected=new Set(selectedIds.map(String));
 const rows=sections.filter(section=>selected.has(String(section.id)));
 return {sectionIds:rows.map(section=>String(section.id)),years:[...new Set(rows.map(section=>Number(section.year_number)))].sort((a,b)=>a-b)};
}
export function toggleTimetableYear(sections,selectedIds,year){
 const ids=sections.filter(section=>Number(section.year_number)===Number(year)).map(section=>String(section.id));
 const selected=new Set(timetableScope(sections,selectedIds).sectionIds),remove=ids.every(id=>selected.has(id));
 for(const id of ids){if(remove)selected.delete(id);else selected.add(id);}
 return timetableScope(sections,[...selected]).sectionIds;
}
