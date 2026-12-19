import test from 'node:test';
import assert from 'node:assert/strict';
import {PDFDocument,StandardFonts} from 'pdf-lib';
import {analyzeFourYearSyllabus,detectSemesterHeading} from '../src/services/fourYearSyllabusParser.js';
import {splitFourYearStructure} from '../src/services/hodSyllabusStructure.js';

test('normalizes common four-year semester headings',()=>{
 for(const [heading,ordinal,year] of [['I Year - I Semester',1],['I Year I Semester',1],['I B.Tech I Semester',1],['SEMESTER-I',1,1],['1-1',1],['Second Year First Semester',3],['IV Year - II Semester',8]]){
  assert.equal(detectSemesterHeading(heading,year)?.ordinal,ordinal,heading);
 }
});

test('multiline course tables use their own credits instead of textbook ISBNs',async()=>{
 const doc=await PDFDocument.create(),font=await doc.embedFont(StandardFonts.Helvetica);
 function addPage(lines){const page=doc.addPage([612,792]);let y=740;for(const line of lines){page.drawText(line,{x:40,y,size:10,font});y-=18;}}
 addPage(['I Year - I Semester','Course Structure','24BM11RC01 BS Calculus and Differential Equations','3','0 30 70 100','3','24CT11RC04 ES Programming Lab','0','3','50 50 100','1.5','24BC11MC01 MC Environment Science','2 0 - 100 100 0','Total Credits 4.5']);
 for(const code of ['24BM11RC01','24CT11RC04','24BC11MC01'])addPage(['I Year B.Tech I Semester','Course Details',`Course Code: ${code}`,'Textbooks: Calculus 2015. ISBN 111105160']);
 const rows=await splitFourYearStructure(Buffer.from(await doc.save()));
 assert.equal(rows.length,3);
 assert.deepEqual(rows.map(row=>row.credits),[3,1.5,0]);
 assert.deepEqual(rows.map(row=>row.periodsPerWeek),[3,3,2]);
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

test('splits a four-year PDF into HOD sheet compatible semester subjects',async()=>{
 const doc=await PDFDocument.create(),font=await doc.embedFont(StandardFonts.Helvetica),roman=['I','II','III','IV'];
 function addPage(lines){const page=doc.addPage([612,792]);let y=740;for(const line of lines){page.drawText(line,{x:40,y,size:10,font});y-=18;}}
 addPage(['DEPARTMENT OF ELECTRONICS AND COMMUNICATION ENGINEERING','B.Tech. Electronics and Communication Engineering','Course Structure Semester Scheme']);
 for(let term=1;term<=8;term++){
  const year=Math.ceil(term/2),sem=term%2?1:2,code=`24ECE11${String(term).padStart(2,'0')}PC01`;
  addPage([`${roman[year-1]} Year - ${roman[sem-1]} Semester`,'Course Structure',`1 ${code} PC Signal Processing 3 1 0 0 4`]);
  addPage([`${roman[year-1]} Year B.Tech ${roman[sem-1]} Semester`,'Signal Processing',`Course Code: ${code}`,'L-T-P-C 3-1-0-4']);
 }
 const rows=await splitFourYearStructure(Buffer.from(await doc.save()),{program:'B.Tech ECE'});
 assert.equal(rows.length,8);
 assert.deepEqual([...new Set(rows.map(row=>row.semester))].sort(),[1,2,3,4,5,6,7,8]);
 assert(rows.every(row=>row.year>=1&&row.year<=4&&row.code&&row.title&&row.type&&row.periodsPerWeek>=0&&row.pdf.subarray(0,5).toString()==='%PDF-'));
});
