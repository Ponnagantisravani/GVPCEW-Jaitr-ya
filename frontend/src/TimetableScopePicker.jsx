import React from 'react';
import {timetableScope,toggleTimetableYear} from './timetable-scope.js';
const ROMAN=['','I','II','III','IV'];

export function TimetableScopePicker({sections,selectedIds,onChange,disabled=false}){
 const scope=timetableScope(sections,selectedIds),years=[...new Set(sections.map(section=>Number(section.year_number)))].sort((a,b)=>a-b);
 return <div className="tgen-scope-picker">
  <div className="tgen-scope-heading"><strong>Years to generate</strong><div><button type="button" className="tgen-btn" disabled={disabled||!sections.length} onClick={()=>onChange(sections.map(section=>String(section.id)))}>All years</button><button type="button" className="tgen-btn" disabled={disabled||!scope.sectionIds.length} onClick={()=>onChange([])}>Clear selection</button></div></div>
  <p className="tgen-scope-help">Choose one year or combine years, then choose their sections. Only selected classes are checked and generated.</p>
  <div className="tgen-pills" role="group" aria-label="Years to generate">{years.map(year=>{
   const ids=sections.filter(section=>Number(section.year_number)===year).map(section=>String(section.id)),count=ids.filter(id=>scope.sectionIds.includes(id)).length;
   return <button type="button" key={year} className={`tgen-pill ${count?'selected':''}`} aria-pressed={count>0} disabled={disabled} onClick={()=>onChange(toggleTimetableYear(sections,scope.sectionIds,year))}>Year {ROMAN[year]||year} ({count}/{ids.length} sections)</button>;
  })}</div>
  <p className="tgen-scope-summary" role="status">{scope.years.length?`Generating for ${scope.years.map(year=>'Year '+(ROMAN[year]||year)).join(', ')}: ${scope.sectionIds.length} section(s).`:'Select at least one year and section to run the pre-check.'}</p>
  <strong>Sections in scope ({scope.sectionIds.length} selected)</strong>
  <div className="tgen-pills" role="group" aria-label="Sections to generate">{sections.filter(section=>scope.years.includes(Number(section.year_number))).map(section=>{
   const id=String(section.id),checked=scope.sectionIds.includes(id);
   return <button type="button" key={id} className={`tgen-pill ${checked?'selected':''}`} aria-pressed={checked} disabled={disabled} onClick={()=>onChange(checked?scope.sectionIds.filter(value=>value!==id):[...scope.sectionIds,id])}>Year {ROMAN[section.year_number]||section.year_number} · {section.section_name} (Sem {section.activeSemester||section.semester_number}{section.batchAcademicYear?` · ${section.batchAcademicYear}`:''})</button>;
  })}</div>
 </div>;
}
