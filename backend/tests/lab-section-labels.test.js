import test from 'node:test';
import assert from 'node:assert/strict';
import {labSectionOptions,normalizeLabSection} from '../../shared/labSectionLabels.js';

test('lab section options follow the assignment sheet labels instead of fixed A-D buttons',()=>{
 assert.deepEqual(labSectionOptions([{name:'Section A'},{name:'CSE-B'},{name:'Section C'},{name:'Section D'},{name:'Section E'}]),['A','B','C','D','E']);
 assert.deepEqual(labSectionOptions(['Section 1','CSE-02','Section 3']),['1','02','3']);
 assert.deepEqual(labSectionOptions([{name:'Section A'},{name:'A'},{name:'Section 1A'}]),['A','1A']);
});

test('lab section normalization is shared for display names and coordinator section mapping',()=>{
 assert.equal(normalizeLabSection('Section CSE-A'),'A');
 assert.equal(normalizeLabSection('CSE 2'),'2');
 assert.equal(normalizeLabSection('AB'),'AB');
});
