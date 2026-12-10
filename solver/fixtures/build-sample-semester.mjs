import { writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = dirname(fileURLToPath(import.meta.url));
const sections = ['A', 'B', 'C', 'D'].map(letter => ({
  id: `III-CSE-${letter}`, name: `III CSE-${letter}`, year: 3, semester: 6,
  days: [1, 2, 3, 4, 5, 6], periodsPerDay: 6, lunchAfter: 3,
}));
const teachers = new Map();
const tasks = [];
const sharedLabTeams = {
  'NETWORKS-LAB': ['MAIN', 'ASSISTANT-1', 'ASSISTANT-2'].map(role => `T-NETWORKS-LAB-${role}`),
  'PROJECT-LAB': ['MAIN', 'ASSISTANT-1', 'ASSISTANT-2'].map(role => `T-PROJECT-LAB-${role}`),
};
const addTeacher = (id, name = id) => {
  if (!teachers.has(id)) teachers.set(id, { id, name, days: [1, 2, 3, 4, 5, 6], firstPeriodLimit: 1, maxPerDay: 6, maxPerWeek: 30 });
  return id;
};
for (const [code, team] of Object.entries(sharedLabTeams)) team.forEach((id, index) => addTeacher(id, `${code} faculty ${index + 1}`));

// Each section has 21 theory periods, two three-period labs, one library
// period, and eight shared elective periods: exactly 36 periods per week.
const theory = [
  ['CNS', 'Computer Networks', 5], ['DBMS', 'Database Systems', 4],
  ['DAA', 'Design and Analysis of Algorithms', 4], ['SE', 'Software Engineering', 4],
  ['AI', 'Artificial Intelligence', 4],
];
for (const section of sections) {
  for (const [code, subjectName, count] of theory) {
    const teacherId = addTeacher(`T-${section.id}-${code}`, `${subjectName} teacher (${section.name})`);
    for (let i = 1; i <= count; i++) tasks.push({
      key: `${section.id}-${code}-${i}`, classIds: [section.id], subjectId: `SUB-${code}`,
      subjectName, subjectCode: code, teacherIds: [teacherId], periodCount: 1,
      type: 'theory',
    });
  }
  const labSpecs = [
    ['NETWORKS-LAB', 'Networks Lab', ['LAB-A1', 'LAB-A2']],
    ['PROJECT-LAB', 'Project Lab', ['LAB-B1', 'LAB-B2']],
  ];
  for (const [code, subjectName, roomIds] of labSpecs) {
    const teacherIds = sharedLabTeams[code];
    tasks.push({ key: `${section.id}-${code}`, classIds: [section.id], subjectId: `LAB-${code}`,
      subjectName, subjectCode: code, teacherIds, periodCount: 3,
      type: 'lab', roomIds, });
  }
  tasks.push({ key: `${section.id}-LIBRARY`, classIds: [section.id], subjectId: 'LIBRARY',
    subjectName: 'Library', subjectCode: 'LIB', teacherIds: [], periodCount: 1, type: 'library' });
}

// Every occurrence is one shared event containing all four sections, so each
// elective is simultaneous across the semester by construction.
for (const [code, name] of [['PE', 'Professional Elective'], ['OE', 'Open Elective']]) {
  const teacherId = addTeacher(`T-ELECTIVE-${code}`, `${name} coordinator`);
  for (let i = 1; i <= 4; i++) tasks.push({ key: `III-CSE-${code}-${i}`,
    classIds: sections.map(section => section.id), subjectId: `ELECTIVE-${code}`,
    subjectName: name, subjectCode: code, teacherIds: [teacherId], periodCount: 1,
    type: 'elective', alignmentKey: `III-CSE-${code}-${i}` });
}

const rules = [];
const addRule = (id, rule_code, scope_type, scope_ref, mode, params, weight = 0) => rules.push({
  id, department: 'CSE', programme: 'B.Tech', academic_year: 'SAMPLE',
  year_of_study: 3, semester: 6, scope_type, scope_ref, rule_code, params,
  mode, weight, status: 'active', source: 'sample_fixture',
});
addRule('RULE-WEEKLY-36', 'weekly_periods_match', 'semester', '6', 'strict', { require_full_grid: true });
addRule('RULE-FIRST-HOUR-DEVI-LIKE', 'first_hour_caps', 'teacher', 'T-III-CSE-A-CNS', 'strict', { max_theory: 1, max_lab: 0, max_total: 1 });
addRule('RULE-NEVER-FIRST', 'never_first_hour', 'teacher', 'T-III-CSE-B-DBMS', 'strict', { period: 1 });
for (const code of ['NETWORKS-LAB', 'PROJECT-LAB']) for (const teacher of sharedLabTeams[code]) {
  addRule(`RULE-ONE-LAB-${teacher}`, 'one_lab_per_day', 'teacher', teacher, 'strict', { max: 1 });
  addRule(`RULE-LAB-REST-${teacher}`, 'free_period_after_lab', 'teacher', teacher, 'strict', { periods: 1 });
}
addRule('RULE-TEACHER-GAPS', 'no_back_to_back', 'teacher', 'T-III-CSE-A-CNS', 'preferred', { exception_days: 1 }, 80);
addRule('RULE-ELECTIVES-SYNC', 'elective_sync', 'semester', '6', 'strict', {
  section_ids: sections.map(section => section.id), groups: ['ELECTIVE-PE', 'ELECTIVE-OE'],
});
for (const section of sections) addRule(`RULE-LIBRARY-${section.id}`, 'library_once', 'section', section.id, 'strict', { periods_per_week: 1 });
addRule('RULE-LABS-START', 'lab_start_slots', 'semester', '6', 'strict', { starts: [1, 4] });
addRule('RULE-SUBJECT-SPACING', 'subject_once_per_day', 'semester', '6', 'strict', { max_per_day: 1 });
addRule('RULE-CNS-WINDOW', 'availability_window', 'teacher', 'T-III-CSE-A-CNS', 'strict', { days: [2, 3, 4, 5, 6], unavailable_periods: [1] });
addRule('RULE-DBMS-REQUIRED', 'required_slot', 'teacher', 'T-III-CSE-B-DBMS', 'strict', { slots: [{ day: 2, period: 3 }] });
addRule('RULE-EXTENDED-DAY', 'finish_by', 'teacher', 'T-III-CSE-D-AI', 'strict', { last_period: 5, extended_to: 6, extended_days: 1 });
addRule('RULE-LAB-ROOM-POOL', 'lab_room_lock', 'semester', '6', 'strict', {
  pools: [{ rooms: ['LAB-A1', 'LAB-A2'] }, { rooms: ['LAB-B1', 'LAB-B2'] }],
});

const input = {
  years: [{ year: 3, semester: 6, settings: { days: [1, 2, 3, 4, 5, 6], periodsPerDay: 6, lunchAfter: 3 } }],
  periods: Array.from({ length: 6 }, (_, i) => ({ day: i + 1, teachingPeriods: [1, 2, 3, 4, 5, 6] })),
  classes: sections,
  tasks,
  teachers: [...teachers.values()],
  rooms: [
    ...['CLASS-A', 'CLASS-B', 'CLASS-C', 'CLASS-D'].map((id, i) => ({ id, name: `Section room ${i + 1}`, type: 'classroom', year: 3, capacity: 60, active: true })),
    ...['LAB-A1', 'LAB-A2', 'LAB-B1', 'LAB-B2'].map(id => ({ id, name: id, type: 'lab', capacity: 60, active: true })),
  ],
  labVenues: [
    { id: 'POOL-A', name: 'CS Lab Pair A', active: true, roomIds: ['LAB-A1', 'LAB-A2'], years: [3] },
    { id: 'POOL-B', name: 'CS Lab Pair B', active: true, roomIds: ['LAB-B1', 'LAB-B2'], years: [3] },
  ],
  secondPersons: [...teachers.values()].map(teacher => ({ id: teacher.id })),
  electiveBlocks: [], labPrecheck: [], labTeamPrecheck: [], lockedCells: [], blockedSlots: [],
  fixedEvents: [], previous: [], rules, allowBestEffort: false,
  weights: { teacherGaps: 0, sameSubjectPerDay: 3, stability: 5 },
  timeLimitSeconds: 30, randomSeed: 42,
};

const hodSubjects = [];
for (const [code, subjectName, periodsPerWeek] of theory) {
  const assignments = Object.fromEntries(sections.map(section => [section.name.split('-').at(-1), [`T-${section.id}-${code}`]]));
  hodSubjects.push({ id: `SUB-${code}`, code, name: subjectName, type: 'theory', periodsPerWeek, assignments, confirmed: true });
}
for (const [code, subjectName] of [['NETWORKS-LAB', 'Networks Lab'], ['PROJECT-LAB', 'Project Lab']]) {
  hodSubjects.push({ id: `LAB-${code}`, code, name: subjectName, type: 'lab', periodsPerWeek: 3,
    assignments: Object.fromEntries(sections.map(section => [section.name.split('-').at(-1), sharedLabTeams[code]])), confirmed: true });
}
for (const [code, name, teacher] of [['PE', 'Professional Elective', 'T-ELECTIVE-PE'], ['OE', 'Open Elective', 'T-ELECTIVE-OE']]) {
  hodSubjects.push({ id: `ELECTIVE-${code}`, code: `ELECTIVE-${code}`, name, type: 'elective', periodsPerWeek: 4,
    electiveBlockKey: code, assignments: Object.fromEntries(sections.map(section => [section.name.split('-').at(-1), [teacher]])), confirmed: true });
}
const hodAssignmentSheet = { years: Array.from({ length: 4 }, (_, index) => ({
  year: index + 1,
  sections: ['A', 'B', 'C', 'D'].map(letter => ({ name: letter, academicYear: '2026-2027', homeRoomId: '', studentCount: 60, batchSize: 60 })),
  semesters: [1, 2].map(term => ({ semester: index * 2 + term, subjects: index === 2 && term === 2 ? hodSubjects : [] })),
})) };

const periodsBySection = new Map(sections.map(section => [section.id, 0]));
for (const task of tasks) for (const id of task.classIds) periodsBySection.set(id, periodsBySection.get(id) + task.periodCount);
for (const [id, total] of periodsBySection) if (total !== 36) throw new Error(`${id}: expected 36 periods, got ${total}`);

await writeFile(resolve(base, 'sample-semester.json'), `${JSON.stringify(input, null, 2)}\n`);
await writeFile(resolve(base, 'sample-hod-assignment-sheet.json'), `${JSON.stringify(hodAssignmentSheet, null, 2)}\n`);
console.log(`Wrote solver and HOD fixtures with ${sections.length} sections, ${tasks.length} solver events, ${rules.length} rules; each section has 36 weekly periods and lab assignments have three faculty IDs.`);
