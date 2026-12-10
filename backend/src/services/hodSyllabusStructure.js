import {analyzeFourYearSyllabus} from './fourYearSyllabusParser.js';

export async function splitFourYearStructure(bytes,options={}){
 return analyzeFourYearSyllabus(bytes,options);
}
