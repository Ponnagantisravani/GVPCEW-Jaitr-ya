import cseSyllabusIndex from '../data/cse-syllabus-index.json' with {type:'json'};
import {extractPdfPages,parseCourseStructure,parseSyllabusPdf} from './syllabusPdfParser.js';

const asText=value=>String(value||'').trim();
const asNumber=(value,fallback=0)=>{const n=Number(value);return Number.isFinite(n)?n:fallback;};
const romanValues={I:1,II:2,III:3,IV:4,V:5,VI:6,VII:7,VIII:8};
function semesterNumber(item){
  const direct=asNumber(item.semester_number,0);
  if(direct>=1&&direct<=8)return direct;
  const label=asText(item.semester||item.semesterLabel);
  const match=/(?:semester|sem)\s*[-.:]?\s*(VIII|VII|VI|V|IV|III|II|I|[1-8])\b/i.exec(label);
  if(!match)return 0;
  const value=match[1].toUpperCase();
  return romanValues[value]||asNumber(value,0);
}
function yearNumber(item,semester){
  const direct=asNumber(item.year_number,0);
  if(direct>=1&&direct<=4)return direct;
  const match=/(I|II|III|IV|1|2|3|4)\s*(?:year|b\.?\s*tech)/i.exec(asText(item.year));
  if(match)return romanValues[match[1].toUpperCase()]||asNumber(match[1],0);
  return semester?Math.ceil(semester/2):0;
}

/** Reuse the existing syllabus parser and enrich its page slices with the
 * reviewed semester map already used by the CSE curriculum index. */
export async function splitFourYearStructure(bytes,{program=''}={}){
  const {pages}=await extractPdfPages(bytes);
  const {courseIndex:sourceIndex}=parseCourseStructure(pages,{inferSemesterFromStructure:true});
  const detected=await parseSyllabusPdf(bytes,{department:program,inferSemesterFromStructure:true});
  return detected.map(item=>{
    const code=asText(item.course_code||item.courseCode).toUpperCase();
    const source=sourceIndex.find(entry=>entry.course_code===code||entry.course_code.replace(/II/g,'11')===code.replace(/II/g,'11'));
    const isCsm=/\b(?:CSM|AI\s*&\s*ML|AI\s*AND\s*ML)\b/i.test(`${program} ${pages.slice(0,8).map(page=>page.text).join(' ')}`)
      || /^24AI/i.test(code);
    const indexed=isCsm?null:(cseSyllabusIndex[code]||cseSyllabusIndex[code.replace(/II/g,'11')]);
    const sourceTitle=asText(source?.course_title);
    const parsedTitle=asText(item.course_name||item.courseTitle);
    const usable=title=>title.length>=3&&!/^\[?\s*(?:CSE\s*\(?\s*AI\s*&\s*ML|R\d{2}\s*[-–]?\s*SYLLABUS|SYLLABUS\s+OF|COURSE\s+CODE)\b/i.test(title)&&!/^\[?\s*\]?$/.test(title);
    const title=usable(sourceTitle)?sourceTitle:usable(parsedTitle)?parsedTitle:asText(indexed?.title)||`Course ${code}`;
    const semester=asNumber(source?.semester_number,0)||asNumber(indexed?.semester,0)||semesterNumber(item);
    const year=asNumber(source?.year_number,0)||asNumber(indexed?.year,0)||yearNumber(item,semester);
    if(!code||!year||!semester)return null;
    const category=asText(source?.category||indexed?.type||item.category).toLowerCase();
    const subjectText=`${category} ${code} ${title}`;
    const type=/\b(honou?rs?|minor)\b/i.test(subjectText)?'honours':indexed?.elective||/\b(open|professional) elective\b|\b(oe|pe)\b/i.test(subjectText)?'elective':/lab/i.test(category+' '+title)?'lab':'theory';
    const pdf=Buffer.from(item.pdf_base64||'','base64');
    if(pdf.subarray(0,5).toString()!=='%PDF-')return null;
    return {item,code,title,year,semester,type,credits:asNumber(source?.credits??indexed?.credits??item.credits,0),periodsPerWeek:asNumber(asNumber(source?.l??indexed?.l??item.l)+asNumber(source?.p??indexed?.p??item.p),0),pdf};
  }).filter(Boolean);
}
