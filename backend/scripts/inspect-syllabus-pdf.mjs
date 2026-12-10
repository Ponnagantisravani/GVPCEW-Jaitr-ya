import {readFile} from 'node:fs/promises';
import {analyzeFourYearSyllabus} from '../src/services/fourYearSyllabusParser.js';
const input=process.argv[2];
if(!input)throw new Error('Pass a PDF path.');
const result=await analyzeFourYearSyllabus(await readFile(input));
console.log(JSON.stringify({totalPages:result.totalPages,metadata:result.metadata,report:result.report,semesterSamples:result.semesters.map(term=>({year:term.year,semester:term.semester,courses:term.courses.map(course=>({code:course.code,title:course.title,confidence:course.confidence,hasSyllabusPdf:course.hasSyllabusPdf}))})),professionalElectives:result.professionalElectives.map(x=>x.code),openElectives:result.openElectives.map(x=>x.code),minor:result.minorElectives.map(x=>x.code),honors:result.honorsElectives.map(x=>x.code),catalogHeadings:result.structureTableText.flatMap(x=>x.text.split(/\r?\n/).filter(line=>/elective|minor|honou?r/i.test(line)).map(line=>({page:x.page,line})))},null,2));
