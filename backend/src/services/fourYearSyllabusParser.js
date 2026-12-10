import {PDFDocument} from 'pdf-lib';
import {extractPdfPages} from './syllabusPdfParser.js';

const clean=value=>String(value||'').replace(/[\u00a0\t]+/g,' ').replace(/\s+/g,' ').trim();
const joinSpacedLetters=value=>String(value||'').replace(/(?:\b[A-Za-z]\s+){2,}[A-Za-z]\b/g,match=>match.replace(/\s+/g,''));
const roman=new Map([['I',1],['II',2],['III',3],['IV',4]]);
const numeral='(?:IV|III|II|I|4|3|2|1|fourth|third|second|first)';
const toNumber=value=>roman.get(String(value).toUpperCase())||({'first':1,'second':2,'third':3,'fourth':4}[String(value).toLowerCase()])||Number(value)||0;
const fallbackCode=/\b\d{2}[A-Z0-9]{6,8}\b/gi;
const genericCode=/\b(?=[A-Z0-9]{7,16}\b)(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]+\b/gi;
const marker=/\bCourse\s*Code\s*:?\s*/i;
const semesterWords=new RegExp(`(?:${numeral})\\s*(?:year\\s*)?(?:[-–:]\\s*)?(?:b\\.?\\s*tech\\.?\\s*)?(?:${numeral})\\s*(?:semester|sem\\b)`,'i');

function detectSemesterHeading(value,currentYear=0){
 const text=clean(value).replace(/[–—]/g,'-');
 let match=new RegExp(`\\b(${numeral})\\s*year\\s*[-:]?\\s*(?:b\\.?\\s*tech\\.?\\s*)?(${numeral})\\s*semester\\b`,'i').exec(text);
 if(match){const year=toNumber(match[1]),semester=toNumber(match[2]);if(year>=1&&year<=4&&semester>=1&&semester<=2)return {year,semester,ordinal:(year-1)*2+semester,label:`Year ${year} Semester ${semester}`};}
 match=new RegExp(`\\b(${numeral})\\s*b\\.?\\s*tech\\.?\\s*(${numeral})\\s*(?:semester|sem\\b)`,`i`).exec(text);
 if(match){const year=toNumber(match[1]),semester=toNumber(match[2]);if(year>=1&&year<=4&&semester>=1&&semester<=2)return {year,semester,ordinal:(year-1)*2+semester,label:`Year ${year} Semester ${semester}`};}
 match=/\b(?:semester|sem)\s*[-:]?\s*(1|2|I|II)\b/i.exec(text)||/\b(1|2|I|II)\s*(?:st|nd)?\s*semester\b/i.exec(text);
 if(match&&currentYear>=1&&currentYear<=4){const semester=toNumber(match[1]);return {year:currentYear,semester,ordinal:(currentYear-1)*2+semester,label:`Year ${currentYear} Semester ${semester}`};}
 match=/\b(1|2|3|4)\s*[-/]\s*([1-2])\b/.exec(text);
 if(match){const year=Number(match[1]),semester=Number(match[2]);return {year,semester,ordinal:(year-1)*2+semester,label:`Year ${year} Semester ${semester}`};}
 match=new RegExp(`\\b(${numeral})\\s*year\\s*(${numeral})\\s*semester\\b`,'i').exec(text);
 if(match){const year=toNumber(match[1]),semester=toNumber(match[2]);if(year>=1&&year<=4&&semester>=1&&semester<=2)return {year,semester,ordinal:(year-1)*2+semester,label:`Year ${year} Semester ${semester}`};}
 return null;
}

function codesIn(text,learned=[]){
 const found=new Set();
 for(const code of learned){const re=new RegExp(`\\b${code.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\b`,'gi');if(re.test(text))found.add(code);}
 if(learned.length){for(const candidate of text.match(/\b[A-Z0-9]{7,20}\b/gi)||[]){const code=learned.find(value=>candidate.toUpperCase().startsWith(value));if(code)found.add(code);}}else for(const pattern of [fallbackCode,genericCode]){pattern.lastIndex=0;for(const match of text.matchAll(pattern))found.add(match[0].toUpperCase());pattern.lastIndex=0;}
 return [...found];
}
function isCourseStructurePage(page){return /course\s*structure|scheme\s*of\s*instruction|curriculum\s*structure|semester\s*scheme/i.test(page.text||'');}
function categoryFromRow(text,code){const rest=clean(text.slice(text.toUpperCase().indexOf(code)+code.length));const token=/^([A-Z][A-Z0-9]{1,7})\b/.exec(rest);return token?.[1]||'';}
function rowTitle(text,code){let rest=clean(text.slice(text.toUpperCase().indexOf(code)+code.length));rest=rest.replace(/^(?:[A-Z][A-Z0-9]{1,7})\s+/,'');const numericAt=rest.search(/\b\d+(?:\.\d+)?\b/);if(numericAt>=0)rest=rest.slice(0,numericAt);return clean(rest.replace(/[|•]+/g,' '));}
function structureRowTitle(lines,index,code){const first=rowTitle(lines[index],code),parts=[first];for(const line of lines.slice(index+1,index+7)){if(codesIn(line).length||/^\d+(?:\.\d+)?(?:\s+\d+(?:\.\d+)?)*$/.test(line)||/^total\s+credits/i.test(line))break;if(line.length>2&&!/^(?:theory|lab|elective|professional elective|open elective|l\s*[-:]|t\s*[-:]|p\s*[-:]|d\s*[-:]|c\s*[-:])/i.test(line))parts.push(line);}return clean(parts.filter(Boolean).join(' '));}function parseStructureLtp(line,code){const rest=line.slice(line.toUpperCase().indexOf(code)+code.length).replace(/^\s*[A-Z][A-Z0-9]{1,7}\b/,'');const nums=rest.match(/\b\d+(?:\.\d+)?\b/g)||[];if(nums.length>=4){const values=nums.slice(-5),[l='0',t='0',p='0']=values,credits=values.at(-1);return {l,t,p,credits,ltpc:`${l}-${t}-${p}-${credits}`};}return {l:'',t:'',p:'',credits:'',ltpc:''};}
function parseCreditLtp(lines){const joined=lines.join(' ');let m=/\bL\s*[-/]?\s*T\s*[-/]?\s*P(?:\s*[-/]?\s*D)?\s*[-/]?\s*C\s*[:=]?\s*(\d+(?:\.\d+)?)\s*[-–/]\s*(\d+(?:\.\d+)?)\s*[-–/]\s*(\d+(?:\.\d+)?)\s*(?:[-–/]\s*(\d+(?:\.\d+)?))?/i.exec(joined);if(m){const [l,t,p]=m.slice(1,4).map(x=>x||'0');return {l,t,p,credits:m[4]||String(Number(l)+Number(p)/2),ltpc:`${l}-${t}-${p}-${m[4]||String(Number(l)+Number(p)/2)}`};}
 const nums=(joined.match(/\b\d+(?:\.\d+)?\b/g)||[]);if(nums.length>=4){const values=nums.slice(-5);const credits=values.at(-1);return {l:values.at(-4)||'0',t:values.at(-3)||'0',p:values.at(-2)||'0',credits,ltpc:`${values.at(-4)||'0'}-${values.at(-3)||'0'}-${values.at(-2)||'0'}-${credits}`};}return {l:'',t:'',p:'',credits:'',ltpc:''};}
function titleFromPage(page,markerIndex,code){const lines=(page.text||'').split(/\r?\n/).map(clean).filter(Boolean);let markerLine=lines.findIndex(line=>/course\s*code/i.test(line));if(markerLine<0)markerLine=Math.max(0,lines.findIndex(line=>line.toUpperCase().includes(code)));
 const skip=/^(?:\[?(?:common\s+to|professional\s+elective|open\s+elective|elective|course\s*code|department\s+of|b\.?\s*tech|unit\s|course\s+outcomes|course\s+objectives|r\d+\s*[-–]|page\s+\d+|semester\b|[ivx]+\s+year\b)|\s*\[.*\]\s*)/i;
 const candidates=[];for(let i=markerLine-1;i>=Math.max(0,markerLine-8);i--){const line=lines[i];if(skip.test(line)||/^[-\d\s./:]+$/.test(line)||line.length<3)continue;if(/course\s*structure|hours per week|internal marks|external marks/i.test(line))continue;candidates.unshift(line);if(candidates.length>=3)break;}
 if(!candidates.length){const idx=lines.findIndex(line=>line.toUpperCase().includes(code));for(const line of lines.slice(idx+1,idx+5)){if(skip.test(line)||/^[-\d\s./:]+$/.test(line))continue;if(line.length>2)candidates.push(line);if(candidates.length>=2)break;}}
 return clean(candidates.join(' ').replace(/\s*\[(?:common to|professional elective|open elective)[^\]]*\]/ig,'').replace(/\s*\((?:common to|professional elective|open elective)[^)]*\)/ig,''));}
function departmentMetadata(pages){const opening=pages.slice(0,Math.min(10,pages.length)).map(x=>x.text).join('\n');const department=/\bDEPARTMENT\s+OF\s+([^\n]+)/i.exec(opening)?.[1]?.trim().replace(/[.\s]+$/,'')||'';const programLine=opening.split(/\r?\n/).map(clean).find(line=>/\b(?:B\.?\s*Tech\.?|Bachelor\s+of\s+Technology)\b/i.test(line))||'';return {detectedDepartment:department,detectedProgram:programLine};}

export async function analyzeFourYearSyllabus(buffer,{onProgress}={}){
 console.info('[syllabus-split] extract-pages:start');
 const extracted=await extractPdfPages(buffer),pages=extracted.pages;
 onProgress?.({stage:'extract-pages',completed:pages.length,total:pages.length});
 const metadata=departmentMetadata(pages);
 const firstDetailIndex=pages.findIndex(page=>/\bCourse\s*Code\s*:\s*[A-Z0-9]{5,18}\b/i.test(page.text||''));
 const structurePages=pages.filter(page=>!(/\bCourse\s*Code\s*:\s*[A-Z0-9]{5,18}\b/i.test(page.text||''))&&(isCourseStructurePage(page)||Boolean(detectSemesterHeading(page.text))&&codesIn(page.text).length>0));
 console.info('[syllabus-split] structure-pages',{pages:structurePages.map(x=>x.pageNum)});
 const rawCodes=[...new Set(structurePages.flatMap(page=>codesIn(page.text||'')))];
 const learned=rawCodes.filter(code=>/[A-Z]/.test(code.slice(2))&&/\d{2}/.test(code));
 const codePattern=learned.length?new RegExp(`\\b(?:${learned.sort((a,b)=>b.length-a.length).map(code=>code.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|')})\\b`,'gi'):fallbackCode;
 const structure=new Map(),slots=[],electiveCatalogue={professional:[],open:[],minor:[],honors:[]};let currentTerm=null,currentCatalog=null;
 for(const page of structurePages){
  const lines=(page.text||'').split(/\r?\n/).map(clean);
  const pageTerms=lines.map(line=>detectSemesterHeading(line)).filter(Boolean);
  for(let i=0;i<lines.length;i++){
   const heading=detectSemesterHeading(lines[i],currentTerm?.year);if(heading){currentTerm=heading;currentCatalog=null;}
   if(/\bprofessional\s+electives?\b/i.test(lines[i])){currentCatalog='professional';currentTerm=null;}
   else if(/\bopen\s+electives?\b/i.test(lines[i])){currentCatalog='open';currentTerm=null;}
   else if(/\bminor\s+(?:in\b|speciali[sz]ation|courses?|catalogue|catalog)/i.test(lines[i])||/^\s*minor(?:\s+(?:speciali[sz]ation|courses?|catalogue|catalog))?\s*$/i.test(lines[i])||/\bB\.?\s*Tech\.?\s+Minor\b/i.test(lines[i])){currentCatalog='minor';currentTerm=null;}
   else if(/\bhonou?rs?\s+(?:in\b|speciali[sz]ation|courses?|catalogue|catalog)/i.test(lines[i])||/^\s*honou?rs?(?:\s+(?:speciali[sz]ation|courses?|catalogue|catalog))?\s*$/i.test(lines[i])||/\bB\.?\s*Tech\.?\s+Honou?rs?\b/i.test(lines[i])){currentCatalog='honors';currentTerm=null;}
   const line=lines[i],lineCodes=codesIn(line,learned);if(lineCodes.length){
    if(!currentTerm&&pageTerms.length){const available=pageTerms.filter(term=>term.ordinal>=(currentTerm?.ordinal||1));if(available.length===1)currentTerm=available[0];else if(available.length>1){const nearby=lines.slice(Math.max(0,i-8),i+1).join(' '),hint=detectSemesterHeading(nearby);if(hint)currentTerm=hint;}}
    for(const code of lineCodes){const rowLines=lines.slice(i,Math.min(lines.length,i+7));const title=structureRowTitle(lines,i,code)||rowLines.slice(1).find(value=>value&&!codesIn(value,learned).length&&!/^\d+(?:\.\d+)?(?:\s+\d+(?:\.\d+)?)*$/.test(value)&&!/^total\s+credits/i.test(value))||'';const category=categoryFromRow(line,code);const values=parseStructureLtp(line,code);
     let catalog=currentCatalog;if(!catalog&&/\bprofessional\s+elective\b/i.test(line+' '+category))catalog='professional';if(!catalog&&/\bopen\s+elective\b/i.test(line+' '+category))catalog='open';
     const elective=catalog||(/professional\s+elective|\bPE\b/i.test(line+' '+category)?'professional':/open\s+elective|\bOE\b/i.test(line+' '+category)?'open':'');
     if(elective){if(title)electiveCatalogue[elective].push({code,title,category,sourcePage:page.pageNum});continue;}
     if(!currentTerm)continue;
     let finalTitle=title;if(/^[A-Z]{2,5}$/.test(finalTitle||'')){finalTitle=rowLines.slice(1,5).map(clean).find(value=>value&&!codesIn(value,learned).length&&!/^\d+(?:\.\d+)?(?:\s+\d+(?:\.\d+)?)*$/.test(value)&&!/^[A-Z]{2,5}$/.test(value)&&!/^total\s+credits/i.test(value))||finalTitle;}
     if(!structure.has(code))structure.set(code,{code,year:currentTerm.year,semester:currentTerm.semester,ordinal:currentTerm.ordinal,category,title:clean(finalTitle),confidence:'MEDIUM',headerYear:null,headerSemester:null,...values,structurePage:page.pageNum,hasSyllabusPdf:false});
    }
   }else{const slot=/\b(?:PE|OE|Professional\s+Elective|Open\s+Elective)\s*[-:]?\s*(?:[1-9]|[IVX]+)(?:\s*(?:to|[-–])\s*(?:[1-9]|[IVX]+))?\b/i.exec(line);if(slot&&currentTerm)slots.push({slot:clean(slot[0]),kind:/^OE|open/i.test(slot[0])?'open':'professional',year:currentTerm.year,semester:currentTerm.semester,ordinal:currentTerm.ordinal,page:page.pageNum});}
  }
 }
 const structureCodes=[...structure.keys()];
 const catalogCodes=new Set([...electiveCatalogue.professional,...electiveCatalogue.open].map(x=>x.code));
 // Keep the document-derived pattern available for page markers; unknown codes use the generic fallback.
 const pageStarts=[];for(let i=Math.max(0,firstDetailIndex);i<pages.length;i++){
  const page=pages[i],m=/\bCourse\s*Code\s*:\s*([A-Z0-9]{5,18})\b/i.exec(page.text||'');let code='';if(m){const exact=structureCodes.find(x=>x.toUpperCase()===m[1].toUpperCase());if(exact)code=exact;else{code=(codesIn(m[1],structureCodes)[0]||m[1]).toUpperCase();}}
  else{const lines=(page.text||'').split(/\r?\n/);for(let n=0;n<lines.length-1;n++)if(/\bCourse\s*Code\s*:\s*$/i.test(lines[n])){code=(codesIn(lines[n+1],structureCodes)[0]||'').toUpperCase();break;}}
  if(code)pageStarts.push({pageIndex:i,pageNum:page.pageNum,code,page});
 }
 const syllabusByCode=new Map();const sourceDoc=await PDFDocument.load(buffer,{ignoreEncryption:true});
 for(let i=0;i<pageStarts.length;i++){
  const start=pageStarts[i],endPageIndex=(pageStarts[i+1]?.pageIndex??pages.length)-1;
  const body=pages.slice(start.pageIndex,endPageIndex+1),text=body.map(x=>x.text).join('\n');
  const header=detectSemesterHeading(text,0),entry=structure.get(start.code);const pageTitle=titleFromPage(start.page,0,start.code);
  const category=entry?.category||'';const isProfessional=/professional\s+elective|\bPE\b/i.test(text+' '+category),isOpen=/open\s+elective|\bOE\b/i.test(text+' '+category);const electiveBucket=isProfessional?'professional':isOpen?'open':null;
  const confidence=entry&&header?(entry.ordinal===header.ordinal?'HIGH':'LOW'):entry||header?'MEDIUM':'UNASSIGNED';
  const assigned=entry?{year:entry.year,semester:entry.semester,ordinal:entry.ordinal}:header?{year:header.year,semester:header.semester,ordinal:header.ordinal}:null;
  const details=parseCreditLtp(body.slice(0,3).map(x=>x.text));const existing=syllabusByCode.get(start.code);
  const endPage=endPageIndex+1;const pagesToCopy=Array.from({length:endPageIndex-start.pageIndex+1},(_,j)=>start.pageIndex+j);const sub=await PDFDocument.create();const copied=await sub.copyPages(sourceDoc,pagesToCopy);copied.forEach(p=>sub.addPage(p));const pdf=Buffer.from(await sub.save());
  const cleanPageTitle=/\b(?:[A-Za-z]\s+){4,}[A-Za-z]\b/.test(pageTitle)?'':pageTitle;
  const item={code:start.code,title:cleanPageTitle||entry?.title||'',category,year:assigned?.year||null,semester:assigned?.semester||null,ordinal:assigned?.ordinal||null,headerYear:header?.year||null,headerSemester:header?.semester||null,confidence,electiveBucket,l:entry?.l||details.l,t:entry?.t||details.t,p:entry?.p||details.p,credits:entry?.credits||details.credits,ltpc:entry?.ltpc||details.ltpc,pageStart:start.pageNum,pageEnd:endPage,hasSyllabusPdf:true,pdfPath:'',pdf_base64:pdf.toString('base64'),pdf_size_bytes:pdf.length,structurePage:entry?.structurePage||null};
  if(existing){existing.duplicatePages=(existing.duplicatePages||[]).concat({pageStart:item.pageStart,pageEnd:item.pageEnd});}else syllabusByCode.set(start.code,item);
 }
 const courses=[...structure.values()];for(const item of syllabusByCode.values()){
  const base=structure.get(item.code);if(base){Object.assign(base,{...item,title:item.title||base.title,category:item.category||base.category,hasSyllabusPdf:true});}
  else courses.push(item);
 }
 for(const [bucket,rows] of Object.entries(electiveCatalogue))if(['professional','open'].includes(bucket))for(const row of rows)if(!courses.some(course=>course.code===row.code))courses.push({code:row.code,title:row.title,category:row.category,year:null,semester:null,ordinal:null,confidence:'MEDIUM',electiveBucket:bucket,hasSyllabusPdf:false,pageStart:null,pageEnd:null,structurePage:row.sourcePage,l:'',t:'',p:'',credits:'',ltpc:''});
 const warnings=[];const structureSet=new Set([...structureCodes,...catalogCodes]),markerSet=new Set(syllabusByCode.keys());const structureOnly=[...structureSet].filter(code=>!markerSet.has(code));const markerOnly=[...markerSet].filter(code=>!structureSet.has(code));
 if(structureOnly.length)warnings.push({type:'structure_without_syllabus_pages',codes:structureOnly,message:'These structure-table courses have no Course Code page and remain in their semester without a PDF.'});
 if(markerOnly.length)warnings.push({type:'syllabus_without_structure_entry',codes:markerOnly,message:'These Course Code pages are not listed in the structure tables.'});
 for(const item of courses){if(item.electiveBucket)continue;if(item.confidence==='LOW')warnings.push({type:'semester_disagreement',code:item.code,structure:{year:item.year,semester:item.semester},header:{year:item.headerYear,semester:item.headerSemester}});if(item.confidence==='UNASSIGNED')warnings.push({type:'unassigned_course',code:item.code});if(!item.title)warnings.push({type:'missing_title',code:item.code});if(item.duplicatePages)warnings.push({type:'duplicate_course_pages',code:item.code,pages:item.duplicatePages});}
 const semesterCounts=Array.from({length:8},(_,i)=>{const ordinal=i+1;return {year:Math.ceil(ordinal/2),semester:ordinal%2?1:2,ordinal,courses:courses.filter(item=>!item.electiveBucket&&item.ordinal===ordinal).length};});
 const structureTableText=structurePages.map(page=>({page:page.pageNum,text:page.text}));
 const report={structureCodeCount:structureSet.size,courseCodeMarkerCount:markerSet.size,structureOnlyCodes:structureOnly,markerOnlyCodes:markerOnly,semesterCounts:semesterCounts.map(row=>({...row,pdfCourses:courses.filter(item=>!item.electiveBucket&&item.ordinal===row.ordinal&&item.hasSyllabusPdf).length,structureOnlyCourses:courses.filter(item=>!item.electiveBucket&&item.ordinal===row.ordinal&&!item.hasSyllabusPdf).length})),emptySemesters:semesterCounts.filter(x=>!x.courses).map(({year,semester})=>({year,semester})),coursesWithoutTitle:courses.filter(x=>!x.title&&!x.electiveBucket).map(x=>x.code),unassigned:courses.filter(x=>!x.electiveBucket&&x.confidence==='UNASSIGNED').map(x=>x.code),professionalElectiveCount:new Set([...electiveCatalogue.professional.map(x=>x.code),...courses.filter(x=>x.electiveBucket==='professional').map(x=>x.code)]).size,openElectiveCount:new Set([...electiveCatalogue.open.map(x=>x.code),...courses.filter(x=>x.electiveBucket==='open').map(x=>x.code)]).size,warnings};
 console.info('[syllabus-split] complete',{pages:pages.length,structureCodes:structureSet.size,courseMarkers:markerSet.size,semesterCounts:report.semesterCounts.map(x=>x.courses)});
 const unique=(rows)=>[...new Map(rows.map(row=>[row.code,row])).values()];
 return {metadata,totalPages:pages.length,semesters:semesterCounts.map(term=>({...term,courses:courses.filter(item=>!item.electiveBucket&&item.ordinal===term.ordinal).sort((a,b)=>confidenceRank(b.confidence)-confidenceRank(a.confidence)||a.code.localeCompare(b.code))})),professionalElectives:unique([...electiveCatalogue.professional,...courses.filter(x=>x.electiveBucket==='professional')]),openElectives:unique([...electiveCatalogue.open,...courses.filter(x=>x.electiveBucket==='open')]),minorElectives:unique(electiveCatalogue.minor),honorsElectives:unique(electiveCatalogue.honors),electiveSlots:slots,courses,report,structureTableText};
}
function confidenceRank(value){return value==='UNASSIGNED'?4:value==='LOW'?3:value==='MEDIUM'?2:1;}
export {detectSemesterHeading};
