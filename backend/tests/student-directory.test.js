import test from 'node:test';
import assert from 'node:assert/strict';
import {parseInputRows} from '../src/routes/studentDirectory.js';

test('student import normalizes roll numbers as text and never keys students by name',()=>{
 const result=parseInputRows([
  {roll_number:' 324103210001 ',name:'  Adireddi   Sashikala ',section:'3cse1',year:'3'},
  {roll_number:'325103210L07',name:'Jhansi Gandreddy',section:'3CSE1',year:'3'},
  {roll_number:'324103210070',name:'Ponnaganti Sravani',section:'3CSE2',year:'3'},
  {roll_number:'324103210170',name:'Ponnaganti Sravani',section:'3CSE3',year:'3'},
  {roll_number:'324103210170',name:'Different duplicate',section:'3CSE3',year:'3'}
 ]);
 assert.equal(result.valid.length,4);
 assert.equal(result.valid[0].roll_number,'324103210001');
 assert.equal(result.valid[0].name,'Adireddi Sashikala');
 assert.equal(result.valid[1].roll_number,'325103210L07');
 assert.equal(result.valid[2].name,result.valid[3].name);
 assert.equal(result.invalid.length,1);
 assert.match(result.invalid[0].reason,/Duplicate roll number/);
});

test('invalid fields are skipped row by row and name warnings do not block import',()=>{
 const result=parseInputRows([
  {roll_number:'A1',name:'Single',section:'3CSE1',year:'3'},
  {roll_number:'',name:'Missing roll',section:'3CSE1',year:'3'},
  {roll_number:'A3',name:'Wrong Section',section:'3ECE1',year:'3'},
  {roll_number:'A4',name:'Wrong year',section:'3CSE1',year:'5'}
 ]);
 assert.equal(result.valid.length,1);
 assert.deepEqual(result.valid[0].name_flags,['Name has one word']);
 assert.equal(result.invalid.length,3);
 assert.deepEqual(result.invalid.map(row=>row.row),['3','4','5']);
});
