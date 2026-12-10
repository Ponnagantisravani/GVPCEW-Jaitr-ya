import test from 'node:test';
import assert from 'node:assert/strict';
import {PDFDocument,StandardFonts} from 'pdf-lib';
import {analyzeFourYearSyllabus,detectSemesterHeading} from '../src/services/fourYearSyllabusParser.js';

test('normalizes common four-year semester headings',()=>{
 for(const [heading,ordinal,year] of [['I Year - I Semester',1],['I Year I Semester',1],['I B.Tech I Semester',1],['SEMESTER-I',1,1],['1-1',1],['Second Year First Semester',3],['IV Year - II Semester',8]]){
  assert.equal(detectSemesterHeading(heading,year)?.ordinal,ordinal,heading);
 }
});

test('analyzes an ECE four-year fixture without CSE-specific code rules',async()=>{
 const doc=await PDFDocument.create(),font=await doc.embedFont(StandardFonts.Helvetica),roman=['I','II','III','IV'];
 function addPage(lines){const page=doc.addPage([612,792]);let y=740;for(const line of lines){page.drawText(line,{x:40,y,size:10,font});y-=18;}}
 addPage(['DEPARTMENT OF ELECTRONICS AND COMMUNICATION ENGINEERING','B.Tech. Electronics and Communication Engineering','Course Structure Semester Scheme']);
 for(let term=1;term<=8;term++){
  const year=Math.ceil(term/2),semester=term%2?1:2,yearLabel=roman[year-1],semesterLabel=roman[semester-1];
  const codes=[1,2].map(index=>`24ECE11${String(term).padStart(2,'0')}PC0${index}`);
  addPage([`${yearLabel} Year - ${semesterLabel} Semester`,'Course Structure',`1 ${codes[0]} PC Digital Systems 3 1 0 0 4`,`2 ${codes[1]} PC Signal Processing 3 1 0 0 4`]);
  addPage([`${yearLabel} Year B.Tech ${semesterLabel} Semester`,'Digital Systems',`Course Code: ${codes[0]}`,'L-T-P-D-C 3-1-0-0-4']);
  addPage([`${yearLabel} Year B.Tech ${semesterLabel} Semester`,'Signal Processing',`Course Code: ${codes[1]}`,'L-T-P-C 3-1-0-4']);
 }
 const original=console.info;let result;try{console.info=()=>{};result=await analyzeFourYearSyllabus(Buffer.from(await doc.save()));}finally{console.info=original;}
 assert.match(result.metadata.detectedDepartment,/ELECTRONICS/);
 assert.deepEqual(result.report.semesterCounts.map(x=>x.courses),Array(8).fill(2));
 assert.equal(result.report.structureCodeCount,16);
 assert.equal(result.report.courseCodeMarkerCount,16);
 assert.equal(result.report.warnings.length,0);
 assert(result.courses.every(course=>course.confidence==='HIGH'&&course.hasSyllabusPdf&&course.pdf_base64));
 assert(result.courses.every(course=>course.ltpc==='3-1-0-4'));
});
