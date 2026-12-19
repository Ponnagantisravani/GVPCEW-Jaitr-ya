import {pool} from '../src/config/db.js';
import {saveAttendanceRows,saveMarksRows} from '../src/services/facultyBulkSave.js';
import {importStudentRows} from '../src/services/studentBulkImport.js';
import {confirmSyllabus} from '../src/services/confirmSyllabus.js';
import {importRooms} from '../src/services/roomBulkSave.js';
const id='00000000-0000-4000-8000-000000000001',calls=[];
const db={query:async(sql,values)=>{
 calls.push({sql,values});
 if(sql.startsWith('select distinct'))return {rows:[{year_number:1,semester_number:1}]};
 if(sql.startsWith('select id,year_number'))return {rows:[{id,year_number:1,semester_number:1,section_name:'1'}]};
 if(sql.startsWith('select id,code'))return {rows:[]};
 if(sql.startsWith('insert into subjects'))return {rows:[{id,code:'CODE'}]};
 if(sql.startsWith('insert into classrooms'))return {rows:[{id,room_code:'TEST'}]};
 return {rows:[{added:1,updated:0}]};
}};
try{
 await saveAttendanceRows(db,{entries:[{studentId:id,status:'present'}],subjectId:id,classroomId:id,date:'2026-12-15'},id,id);
 await saveMarksRows(db,{entries:[{studentId:id,score:50}],subjectId:id,type:'internal',maximum:100},id);
 await importStudentRows(db,[{year:1,section_number:'1',section:'1CSE1',name:'Test',roll_number:'TEST'}],{id},'2026-2027');
 await confirmSyllabus(db,{id,department_id:id},[{id,subject_code:'CODE',subject_name:'Test',year:1,semester:1}],id);
 await importRooms(db,[{code:'TEST',name:'Test',type:'classroom',capacity:20,department_id:id,slots:[{day:1,start:1,end:2,note:''}]}]);
 const seen=new Set();let checked=0;
 for(const {sql,values} of calls){if(seen.has(sql))continue;seen.add(sql);await pool.query('explain '+sql,values);checked++;}
 console.log('Validated without executing writes:',checked,'SQL statements.');
}finally{await pool.end();}
