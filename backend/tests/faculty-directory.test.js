import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {facultyNameSimilarity,normalizeFacultyName,suggestFacultyShortForm} from '../src/services/facultyDirectory.js';

test('titles and punctuation normalize consistently while initials remain searchable',()=>{
 assert.equal(normalizeFacultyName(' Dr. N. Sharmili '),'nsharmili');
 assert.ok(facultyNameSimilarity('Dr. Sharmili','Dr. N. Sharmili')>=0.85);
 assert.equal(facultyNameSimilarity('Prof. A  Rao','Dr A. Rao'),1);
});

test('the CSE seed contains 31 unique entries with only the requested missing short forms',async()=>{
 const rows=JSON.parse(await readFile(new URL('../seed/faculty.json',import.meta.url),'utf8'));
 assert.equal(rows.length,31);
 assert.deepEqual(rows.filter(row=>row.short_form===null).map(row=>row.serial_no),[7,28,29]);
 assert.equal(new Set(rows.map(row=>row.serial_no)).size,31);
 assert.equal(new Set(rows.map(row=>normalizeFacultyName(row.name))).size,31);
 const forms=rows.filter(row=>row.short_form).map(row=>row.short_form.toLowerCase());
 assert.equal(new Set(forms).size,forms.length);
 assert.equal(rows.find(row=>row.serial_no===3).name,'Dr. N. Sharmili');
});

test('new faculty short forms are suggested from initials',()=>{
 assert.equal(suggestFacultyShortForm('Ms. B. Suvidha'),'BS');
 assert.equal(suggestFacultyShortForm('Dr. A. Lakshmi Rao'),'ALR');
});
