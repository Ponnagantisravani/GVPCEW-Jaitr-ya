import test from 'node:test';
import assert from 'node:assert/strict';
import {parseStructureLoad,parseCourseLoad} from '../src/services/courseLoadParser.js';

test('structure rows separate credits/periods from marks, including multiline cells',()=>{
 assert.deepEqual(parseStructureLoad('BS Calculus and Differential Equations\n3\n0 30 70 100\n3'),{l:'3',t:'0',p:'0',credits:'3',ltpc:'3-0-0-3'});
 assert.equal(parseStructureLoad('ES Programming Lab\n0\n3\n50 50 100\n1.5').credits,'1.5');
 assert.equal(parseStructureLoad('MC Environment Science 2 0 - 100 100 0').credits,'0');
 assert.equal(parseStructureLoad('PC Digital Systems 3 1 0 0 4').ltpc,'3-1-0-4');
 assert.equal(parseStructureLoad('PC Digital Systems 3 1 0 4').ltpc,'3-1-0-4');
});

test('course headers accept labeled load values and ignore bibliography numbers',()=>{
 for(const header of ['L-T-P-C 3-1-0-4','L T P D C\n3 1 0 0 4'])assert.equal(parseCourseLoad([header]).ltpc,'3-1-0-4');
 assert.equal(parseCourseLoad(['L P Credits\n0 3 1.5']).ltpc,'0-0-3-1.5');
 assert.equal(parseCourseLoad(['Textbooks: 1. Calculus 2015 111105160']).credits,'');
 assert.equal(parseCourseLoad(['L-T-P-C 3-1-0-111105160']).credits,'');
});
