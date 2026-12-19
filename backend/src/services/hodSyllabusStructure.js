import {analyzeFourYearSyllabus} from './fourYearSyllabusParser.js';

/** Adapt the shared four-year analyzer's output to the existing HOD sheet schema. */
export async function splitFourYearStructure(bytes,options={}){
  const analysis=await analyzeFourYearSyllabus(bytes,options);
  return analysis.courses
    .filter(course=>!course.electiveBucket&&Number(course.year)>=1&&Number(course.year)<=4&&Number(course.ordinal)>=1&&Number(course.ordinal)<=8&&course.pdf_base64)
    .map(course=>{
      const ltpc=String(course.ltpc||'').split('-').map(Number);
      const pdf=Buffer.from(course.pdf_base64,'base64');
      const title=String(course.title||course.code).trim();
      const type=/honou?rs?|minor/i.test(`${course.category||''} ${title}`)?'honours':course.elective||course.electiveBucket||/\b(?:PE|OE)\b|elective/i.test(`${course.category||''} ${course.code} ${title}`)?'elective':/lab/i.test(`${course.category||''} ${title}`)?'lab':'theory';
      return {
        item:{startPage:course.pageStart,endPage:course.pageEnd},
        code:String(course.code||'').trim().toUpperCase(),title,
        year:Number(course.year),semester:Number(course.ordinal),type,
        credits:Number(course.credits)||0,
        periodsPerWeek:(Number(course.l)||ltpc[0]||0)+(Number(course.p)||ltpc[2]||0),
        pdf
      };
    })
    .filter(course=>course.code&&course.pdf.subarray(0,5).toString()==='%PDF-');
}
