import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkGeneratedTimetable } from '../src/services/timetableScheduleChecker.js';
import { labBlocksPerSection, labDemandBlocks } from '../../shared/labSetupRules.js';
import { electiveAlignmentKey } from '../../shared/timetableAlignment.js';

const fixtureUrl = new URL('../../solver/fixtures/sample-semester.json', import.meta.url);
const sample = JSON.parse(readFileSync(fileURLToPath(fixtureUrl), 'utf8'));
const hodFixtureUrl = new URL('../../solver/fixtures/sample-hod-assignment-sheet.json', import.meta.url);
const hodSample = JSON.parse(readFileSync(fileURLToPath(hodFixtureUrl), 'utf8'));

test('sample semester fixture covers 36 periods per section and the requested exceptions', () => {
  assert.equal(sample.classes.length, 4);
  for (const section of sample.classes) {
    const periods = sample.tasks.filter(task => task.classIds.includes(section.id)).reduce((sum, task) => sum + task.periodCount, 0);
    assert.equal(periods, 36, `${section.name} has exactly 36 periods`);
  }
  assert.equal(sample.tasks.filter(task => task.type === 'elective').length, 8);
  assert.ok(sample.tasks.filter(task => task.type === 'elective').every(task => task.classIds.length === 4));
  assert.ok(sample.tasks.filter(task => task.type === 'lab').every(task => task.teacherIds.length === 3));
  for (const code of ['first_hour_caps', 'never_first_hour', 'one_lab_per_day', 'free_period_after_lab', 'no_back_to_back', 'elective_sync', 'library_once', 'lab_room_lock']) {
    assert.ok(sample.rules.some(rule => rule.rule_code === code), `fixture includes ${code}`);
  }
  const hodTerm = hodSample.years.find(row => row.year === 3).semesters.find(row => row.semester === 6);
  const hodLabs = hodTerm.subjects.filter(subject => subject.type === 'lab');
  assert.equal(hodLabs.length, 2);
  assert.ok(hodLabs.every(subject => subject.periodsPerWeek === 3 && Object.values(subject.assignments).every(ids => ids.length === 3)));
  assert.equal(hodTerm.subjects.filter(subject => subject.type === 'elective').length, 2);
});

test('lab block counts stay consistent between setup and capacity pre-checks', () => {
  assert.equal(labBlocksPerSection({ periodsPerWeek: 3 }), 1);
  assert.equal(labBlocksPerSection({ periodsPerWeek: 6 }), 2);
  assert.equal(labBlocksPerSection({ periodsPerWeek: 1, labBlocksPerWeek: 3 }), 3);
  assert.equal(labDemandBlocks({ labBlocksPerWeek: 2, sections: [
    { studentCount: 120, batchSize: 60 }, { studentCount: 60, batchSize: 60 },
  ] }), 6);
});

test('separate electives align across sections without forcing PE and OE into the same slot', () => {
  assert.equal(electiveAlignmentKey('PE', 3, 6, 0), electiveAlignmentKey('PE', 3, 6, 0));
  assert.notEqual(electiveAlignmentKey('PE', 3, 6, 0), electiveAlignmentKey('OE', 3, 6, 0));
  assert.notEqual(electiveAlignmentKey('PE', 3, 6, 0), electiveAlignmentKey('PE', 3, 6, 1));
});

test('checker flags a teacher scheduled immediately after their lab', () => {
  const labTeacher = sample.tasks.find(task => task.type === 'lab').teacherIds[0];
  const input = {
    classes: [sample.classes[0]],
    tasks: [
      { key: 'LAB', classIds: [sample.classes[0].id], subjectId: 'L', subjectName: 'Lab', subjectCode: 'LAB', teacherIds: [labTeacher], periodCount: 3, type: 'lab' },
      { key: 'AFTER', classIds: [sample.classes[0].id], subjectId: 'T', subjectName: 'Theory', subjectCode: 'T', teacherIds: [labTeacher], periodCount: 1, type: 'theory' },
    ],
    rules: [{ id: 'REST', scope_type: 'teacher', scope_ref: labTeacher, rule_code: 'free_period_after_lab', mode: 'strict', params: { periods: 1 } }],
  };
  const result = { notPlaced: [], events: [
    { key: 'LAB', classIds: [sample.classes[0].id], subjectId: 'L', teacherIds: [labTeacher], day: 1, period: 1, periodCount: 3 },
    { key: 'AFTER', classIds: [sample.classes[0].id], subjectId: 'T', teacherIds: [labTeacher], day: 1, period: 4, periodCount: 1 },
  ] };
  assert.ok(checkGeneratedTimetable(input, result).errors.some(message => message.includes('no 1-period rest after a lab')));
  result.events[1].teacherIds = ['DIFFERENT-TEACHER'];
  assert.ok(checkGeneratedTimetable(input, result).errors.some(message => message.includes('no 1-period rest after a lab')), 'the section also receives its configured free period');
});

test('checker enforces shared lab faculty limits, allowed pools, library count, and elective attendance', () => {
  const input = { classes: sample.classes, tasks: [
    { key: 'LAB-A', classIds: ['III-CSE-A'], subjectId: 'LAB', subjectName: 'Networks Lab', teacherIds: ['SHARED-LAB-TEAM'], periodCount: 3, type: 'lab', roomIds: ['POOL-A-ROOM'] },
    { key: 'LAB-B', classIds: ['III-CSE-B'], subjectId: 'LAB', subjectName: 'Networks Lab', teacherIds: ['SHARED-LAB-TEAM'], periodCount: 3, type: 'lab', roomIds: ['POOL-A-ROOM'] },
    { key: 'PE', classIds: sample.classes.map(section => section.id), subjectId: 'ELECTIVE-PE', subjectName: 'PE', teacherIds: ['PE-TEACHER'], periodCount: 1, type: 'elective' },
    { key: 'LIB-A', classIds: ['III-CSE-A'], subjectId: 'LIB', subjectName: 'Library', teacherIds: [], periodCount: 1, type: 'library' },
  ], rules: [
    { id: 'LIBRARY', scope_type: 'section', scope_ref: 'III-CSE-A', rule_code: 'library_once', mode: 'strict', params: { periods_per_week: 1 } },
    { id: 'ELECTIVES', scope_type: 'semester', scope_ref: '6', rule_code: 'elective_sync', mode: 'strict', params: { section_ids: sample.classes.map(section => section.id), groups: ['ELECTIVE-PE'] } },
  ] };
  const result = { notPlaced: [], events: [
    { key: 'LAB-A', classIds: ['III-CSE-A'], subjectId: 'LAB', teacherIds: ['SHARED-LAB-TEAM'], day: 1, period: 1, periodCount: 3, roomId: 'UNLISTED-LAB' },
    { key: 'LAB-B', classIds: ['III-CSE-B'], subjectId: 'LAB', teacherIds: ['SHARED-LAB-TEAM'], day: 1, period: 4, periodCount: 3, roomId: 'POOL-A-ROOM' },
    { key: 'PE', classIds: ['III-CSE-A', 'III-CSE-B'], subjectId: 'ELECTIVE-PE', teacherIds: ['PE-TEACHER'], day: 2, period: 2, periodCount: 1 },
    { key: 'LIB-A', classIds: ['III-CSE-A'], subjectId: 'LIB', teacherIds: [], day: 2, period: 6, periodCount: 1 },
  ] };
  const errors = checkGeneratedTimetable(input, result).errors;
  assert.ok(errors.some(message => message.includes('daily maximum is one')));
  assert.ok(errors.some(message => message.includes('outside its configured room pool')));
  assert.ok(errors.some(message => message.includes('not scheduled simultaneously')));
  const missingLibrary = checkGeneratedTimetable(input, { ...result, events: result.events.filter(event => event.key !== 'LIB-A') }).errors;
  assert.ok(missingLibrary.some(message => message.includes('expected 1')));
});

