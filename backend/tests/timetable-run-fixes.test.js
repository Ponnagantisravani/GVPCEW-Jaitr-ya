import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFixToSnapshot, applyAllFixesToSnapshot } from '../src/services/timetableRunFixes.js';

function baseSnapshot() {
  return {
    tasks: [
      { key: 'lab-cns', subjectName: 'CNS Lab', type: 'lab', periodCount: 3, classIds: ['c1'], teacherIds: ['T1', 'A1'], secondPersonIds: [], roomIds: ['LAB1'], roomGroups: [['LAB1']] },
      { key: 'th-1', subjectName: 'CN', type: 'theory', periodCount: 1, classIds: ['c1'], teacherIds: ['T2'], secondPersonIds: [] },
    ],
    teachers: [
      { id: 'T1', name: 'Dr. Alpha', maxPerWeek: 26, unavailableSlots: [[1, 1], [1, 2], [1, 3], [2, 1]] },
      { id: 'T2', name: 'Dr. Beta', maxPerWeek: 26, unavailableSlots: [] },
      { id: 'T3', name: 'Dr. Gamma', maxPerWeek: 26, unavailableSlots: [] },
      { id: 'A1', name: 'Asst One', maxPerWeek: 26, unavailableSlots: [] },
    ],
    rooms: [
      { id: 'LAB1', name: 'LAB1', type: 'lab', active: true },
      { id: 'LAB5', name: 'LAB5', type: 'lab', active: true },
      { id: 'R101', name: 'R101', type: 'classroom', active: true },
    ],
    blockedSlots: [{ teacherId: 'T1', day: 1, period: 1, label: 'Busy' }],
    ruleSnapshot: [
      { id: 'lab-starts', evaluator_key: 'lab_start_slots', mode: 'strict', params: { starts: ['P1', 'P4'] } },
      { id: 'room_count_rule', rule_code: 'room_count_rule', mode: 'strict' },
    ],
    roomCountRule: 'n_minus_2',
    roomPlanMode: 'strict',
    roomPoolSettings: { roomCountRule: 'n_minus_2' },
  };
}

test('add_lab_room appends room to task without mutating base snapshot', () => {
  const base = baseSnapshot();
  const next = applyAllFixesToSnapshot(base, [{ kind: 'add_lab_room', taskKey: 'lab-cns', roomId: 'LAB5' }]);
  assert.deepEqual(base.tasks[0].roomIds, ['LAB1']);
  assert.deepEqual(next.tasks[0].roomIds, ['LAB1', 'LAB5']);
  assert.deepEqual(next.tasks[0].roomGroups, [['LAB1'], ['LAB5']]);
});

test('change_teacher updates main teacher and keeps assistant when omitted', () => {
  const next = applyFixToSnapshot(baseSnapshot(), { kind: 'change_teacher', taskKey: 'lab-cns', teacherId: 'T3' });
  assert.deepEqual(next.tasks[0].teacherIds, ['T3', 'A1']);
});

test('free_teacher_time clears unavailableSlots and blockedSlots for freed segment only', () => {
  const next = applyFixToSnapshot(baseSnapshot(), { kind: 'free_teacher_time', taskKey: 'lab-cns', day: 1, startPeriod: 1, endPeriod: 3 });
  assert.deepEqual(next.teachers[0].unavailableSlots, [[2, 1]]);
  assert.equal(next.blockedSlots.length, 0);
});

test('more_start_periods adds extra start token to lab_start_slots rule', () => {
  const next = applyFixToSnapshot(baseSnapshot(), { kind: 'more_start_periods', extraStarts: [{ day: 1, startPeriod: 2 }] });
  assert.deepEqual(next.ruleSnapshot[0].params.starts, ['P1', 'P4', 'P2']);
});

test('raise_teacher_limit, move_teacher_period, and add_classroom update snapshot cleanly', () => {
  const next = applyAllFixesToSnapshot(baseSnapshot(), [
    { kind: 'raise_teacher_limit', teacherId: 'T2', newLimit: 28 },
    { kind: 'move_teacher_period', teacherId: 'T2', toTeacherId: 'T3', taskKey: 'th-1' },
    { kind: 'add_classroom', useAllAssignedRooms: true, roomId: 'all_assigned_rooms' },
  ]);
  assert.equal(next.teachers[1].maxPerWeek, 28);
  assert.deepEqual(next.tasks[1].teacherIds, ['T3']);
  assert.equal(next.roomCountRule, 'all_assigned_rooms');
  assert.equal(next.roomPlanMode, 'ignored');
});
