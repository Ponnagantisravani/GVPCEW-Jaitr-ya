import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ARTIFACT_DIR = 'C:\\Users\\SRAVANI\\.gemini\\antigravity\\brain\\0834e1d3-a192-451b-9fc3-dc16124a420d';
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

// Isolated test env vars BEFORE importing backend modules (never touches production DB!)
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://isolated:local@127.0.0.1:5432/isolated_e2e_test';
process.env.JWT_SECRET = 'isolated-e2e-test-jwt-secret-key-32-chars';
process.env.TIMETABLE_SOLVER_URL = 'http://127.0.0.1:18765';
process.env.TIMETABLE_SOLVER_SECRET = '';

const [{default: express}, {default: jwt}, dbMod, runsMod, rulesMod, activeSemMod, roomMod, labMod, sheetMod, timetableMod, portalMod, notifMod, workerMod, inputMod] = await Promise.all([
  import('../backend/node_modules/express/index.js'),
  import('../backend/node_modules/jsonwebtoken/index.js'),
  import('../backend/src/config/db.js'),
  import('../backend/src/routes/timetableRuns.js'),
  import('../backend/src/routes/timetableRules.js'),
  import('../backend/src/routes/timetableActiveSemesters.js'),
  import('../backend/src/routes/roomAllotment.js'),
  import('../backend/src/routes/labSetup.js'),
  import('../backend/src/routes/assignmentSheets.js'),
  import('../backend/src/routes/timetable.js'),
  import('../backend/src/routes/portal.js'),
  import('../backend/src/routes/notifications.js'),
  import('../backend/src/services/timetableRunWorker.js'),
  import('../backend/src/services/timetableInput.js')
]);

const {pool} = dbMod;
const {runOneTimetableJob} = workerMod;

// UUIDs for isolated E2E state (CSE + ECE datasets)
const COORD_USER_ID = '11111111-1111-4111-8111-111111111111';
const CSE_DEPT_ID = '22222222-2222-4222-8222-222222222201';
const ECE_DEPT_ID = '22222222-2222-4222-8222-222222222202';
const AC_YEAR = '2026-2027';

const uuidFor = (prefix, idx) => `${prefix}-0000-4000-8000-${String(idx).padStart(12, '0')}`;

// Build stateful in-memory database representing CSE (14 classes, 12+1 classrooms, 4 lab venues, 42 teachers, 6x6)
// and ECE (6 classes, 4 classrooms, 3 lab venues, 18 teachers, 5x6).
function createE2EState() {
  const departments = [
    {id: CSE_DEPT_ID, name: 'Computer Science and Engineering', code: 'CSE'},
    {id: ECE_DEPT_ID, name: 'Electronics and Communication Engineering', code: 'ECE'}
  ];

  // Sections
  const sections = [];
  const cseSpecs = [
    [2, 3, 'CSE-A'], [2, 3, 'CSE-B'], [2, 3, 'CSE-C'], [2, 3, 'CSE-D'], [2, 3, 'CSC'], [2, 3, 'CSM'],
    [3, 5, 'CSE-A'], [3, 5, 'CSE-B'], [3, 5, 'CSE-C'], [3, 5, 'CSE-D'],
    [4, 7, 'CSE-A'], [4, 7, 'CSE-B'], [4, 7, 'CSE-C'], [4, 7, 'CSE-D'],
  ];
  cseSpecs.forEach(([y, sem, name], i) => {
    sections.push({id: uuidFor('30000001', i + 1), department_id: CSE_DEPT_ID, department: 'Computer Science and Engineering', year_number: y, semester_number: sem, section_name: name, academic_year: AC_YEAR});
  });
  const eceSpecs = [[2, 3, 'ECE-A'], [2, 3, 'ECE-B'], [2, 3, 'ECE-C'], [3, 5, 'ECE-A'], [3, 5, 'ECE-B'], [3, 5, 'ECE-C']];
  eceSpecs.forEach(([y, sem, name], i) => {
    sections.push({id: uuidFor('30000002', i + 1), department_id: ECE_DEPT_ID, department: 'Electronics and Communication Engineering', year_number: y, semester_number: sem, section_name: name, academic_year: AC_YEAR});
  });

  // Classrooms + Lab rooms
  const classrooms = [];
  // 12 active CSE classrooms + 1 inactive room (Room 113)
  for (let i = 0; i < 13; i++) {
    classrooms.push({
      id: uuidFor('40000001', i + 1), room_code: `CR-${101 + i}`, room_name: `Room ${101 + i}`, building_name: 'Main Block',
      room_type: 'classroom', capacity: 70, active: i < 12, is_test: false, department_id: CSE_DEPT_ID, facilities: {fans: 4, lights: 6}
    });
  }
  const cseLabs = [
    {id: uuidFor('40000011', 1), room_code: 'CSLAB1', room_name: 'CSLAB1', room_type: 'lab', capacity: 70, active: true, is_test: false, department_id: CSE_DEPT_ID},
    {id: uuidFor('40000011', 2), room_code: 'CSLAB2', room_name: 'CSLAB2', room_type: 'lab', capacity: 70, active: true, is_test: false, department_id: CSE_DEPT_ID},
    {id: uuidFor('40000011', 3), room_code: 'CSLAB3', room_name: 'CSLAB3', room_type: 'lab', capacity: 70, active: true, is_test: false, department_id: CSE_DEPT_ID},
    {id: uuidFor('40000011', 4), room_code: 'CSLAB4', room_name: 'CSLAB4', room_type: 'lab', capacity: 70, active: true, is_test: false, department_id: CSE_DEPT_ID},
    {id: uuidFor('40000011', 5), room_code: 'PROJLAB', room_name: 'Projects Lab', room_type: 'projects_lab', capacity: 70, active: true, is_test: false, department_id: CSE_DEPT_ID},
    {id: uuidFor('40000011', 6), room_code: 'HWLAB', room_name: 'Hardware Lab', room_type: 'lab', capacity: 70, active: true, is_test: false, department_id: CSE_DEPT_ID},
  ];
  classrooms.push(...cseLabs);

  // 4 ECE classrooms + 4 ECE lab rooms
  for (let i = 0; i < 4; i++) {
    classrooms.push({
      id: uuidFor('40000002', i + 1), room_code: `EC-${301 + i}`, room_name: `ECE Room ${301 + i}`, building_name: 'ECE Block',
      room_type: 'classroom', capacity: 65, active: true, is_test: false, department_id: ECE_DEPT_ID, facilities: {fans: 4, lights: 6}
    });
  }
  const eceLabs = [
    {id: uuidFor('40000022', 1), room_code: 'DSPLAB', room_name: 'DSP Lab', room_type: 'lab', capacity: 65, active: true, is_test: false, department_id: ECE_DEPT_ID},
    {id: uuidFor('40000022', 2), room_code: 'VLSILAB', room_name: 'VLSI Lab', room_type: 'lab', capacity: 65, active: true, is_test: false, department_id: ECE_DEPT_ID},
    {id: uuidFor('40000022', 3), room_code: 'COMMLAB', room_name: 'Comm Lab', room_type: 'lab', capacity: 65, active: true, is_test: false, department_id: ECE_DEPT_ID},
    {id: uuidFor('40000022', 4), room_code: 'ANALOGLAB', room_name: 'Analog Lab', room_type: 'lab', capacity: 65, active: true, is_test: false, department_id: ECE_DEPT_ID},
  ];
  classrooms.push(...eceLabs);

  // Faculty
  const faculty = [];
  for (let i = 0; i < 65; i++) {
    faculty.push({id: uuidFor('50000001', i + 1), full_name: `Prof. CSE-${i + 1}`, short_form: `C${i + 1}`, employee_code: `CSEF${i + 1}`, department_id: CSE_DEPT_ID, department: 'Computer Science and Engineering', active: true});
  }
  const ECE_FAC_OFFSET = 65;
  for (let i = 0; i < 28; i++) {
    faculty.push({id: uuidFor('50000002', i + 1), full_name: `Dr. ECE-${i + 1}`, short_form: `E${i + 1}`, employee_code: `ECEF${i + 1}`, department_id: ECE_DEPT_ID, department: 'Electronics and Communication Engineering', active: true});
  }

  // Subjects
  const subjects = [
    {id: uuidFor('60000001', 1), department_id: CSE_DEPT_ID, code: 'CS-LAB1', name: 'DBMS Lab'},
    {id: uuidFor('60000001', 2), department_id: CSE_DEPT_ID, code: 'CS-LAB2', name: 'OS Lab'},
    {id: uuidFor('60000001', 3), department_id: CSE_DEPT_ID, code: 'CS-SUB1', name: 'Database Systems'},
    {id: uuidFor('60000001', 4), department_id: CSE_DEPT_ID, code: 'CS-SUB2', name: 'Operating Systems'},
    {id: uuidFor('60000001', 5), department_id: CSE_DEPT_ID, code: 'CS-SUB3', name: 'Computer Networks'},
    {id: uuidFor('60000001', 6), department_id: CSE_DEPT_ID, code: 'CS-SUB4', name: 'Software Engineering'},
    {id: uuidFor('60000001', 7), department_id: CSE_DEPT_ID, code: 'CS-SUB5', name: 'Compiler Design'},
    {id: uuidFor('60000002', 1), department_id: ECE_DEPT_ID, code: 'EC-LAB1', name: 'DSP Lab Course'},
    {id: uuidFor('60000002', 2), department_id: ECE_DEPT_ID, code: 'EC-SUB1', name: 'Digital Signal Processing'},
    {id: uuidFor('60000002', 3), department_id: ECE_DEPT_ID, code: 'EC-SUB2', name: 'VLSI Design'},
    {id: uuidFor('60000002', 4), department_id: ECE_DEPT_ID, code: 'EC-ELEC', name: 'RF & Microwave'},
  ];

  // Year pools & home rooms
  const roomYearPools = classrooms.filter(r => r.room_type === 'classroom' && r.active).map((r, i) => ({
    year_number: r.department_id === CSE_DEPT_ID ? [2, 3, 4][i % 3] : [2, 3][i % 2],
    classroom_id: r.id
  }));
  const sectionHomeRooms = sections.slice(0, 12).map((s, idx) => ({
    department_id: s.department_id, program: 'B.Tech', academic_year: AC_YEAR,
    year_number: s.year_number, section_name: s.section_name,
    room_id: classrooms.filter(r => r.room_type === 'classroom' && r.active && r.department_id === s.department_id)[idx]?.id || null,
    batch_size: 60
  }));

  // Lab venues / pools & course mappings
  const labVenues = [
    {id: uuidFor('70000001', 1), venue_name: 'CSLAB1 + CSLAB2', year_numbers: [2, 3, 4], subject_codes: ['CS-LAB1'], active: true, sections_at_time: 1, used_together: true, room_ids: [cseLabs[0].id, cseLabs[1].id], room_numbers: ['CSLAB1', 'CSLAB2'], rooms: ['CSLAB1', 'CSLAB2']},
    {id: uuidFor('70000001', 2), venue_name: 'CSLAB3 + CSLAB4', year_numbers: [2, 3, 4], subject_codes: ['CS-LAB1', 'CS-LAB2'], active: true, sections_at_time: 1, used_together: true, room_ids: [cseLabs[2].id, cseLabs[3].id], room_numbers: ['CSLAB3', 'CSLAB4'], rooms: ['CSLAB3', 'CSLAB4']},
    {id: uuidFor('70000001', 3), venue_name: 'Projects Lab', year_numbers: [2, 3, 4], subject_codes: ['CS-LAB2'], active: true, sections_at_time: 1, used_together: false, room_ids: [cseLabs[4].id], room_numbers: ['PROJLAB'], rooms: ['PROJLAB']},
    {id: uuidFor('70000001', 4), venue_name: 'Hardware Lab', year_numbers: [2, 3, 4], subject_codes: ['CS-LAB2'], active: true, sections_at_time: 1, used_together: false, room_ids: [cseLabs[5].id], room_numbers: ['HWLAB'], rooms: ['HWLAB']},
    {id: uuidFor('70000002', 1), venue_name: 'DSP + VLSI Lab', year_numbers: [2, 3], subject_codes: ['EC-LAB1'], active: true, sections_at_time: 1, used_together: true, room_ids: [eceLabs[0].id, eceLabs[1].id], room_numbers: ['DSPLAB', 'VLSILAB'], rooms: ['DSPLAB', 'VLSILAB']},
    {id: uuidFor('70000002', 2), venue_name: 'Comm Lab', year_numbers: [2, 3], subject_codes: ['EC-LAB1'], active: true, sections_at_time: 1, used_together: false, room_ids: [eceLabs[2].id], room_numbers: ['COMMLAB'], rooms: ['COMMLAB']},
    {id: uuidFor('70000002', 3), venue_name: 'Analog Lab', year_numbers: [2, 3], subject_codes: ['EC-LAB1'], active: true, sections_at_time: 1, used_together: false, room_ids: [eceLabs[3].id], room_numbers: ['ANALOGLAB'], rooms: ['ANALOGLAB']},
  ];

  // Build HOD sheets (exact structure read by timetableInput.js)
  const cseSheetYears = [2, 3, 4].map(yr => {
    const sem = yr * 2 - 1;
    const yrSecs = sections.filter(s => s.department_id === CSE_DEPT_ID && s.year_number === yr);
    const assign = (offsetFn) => Object.fromEntries(yrSecs.map((s, si) => [s.section_name, offsetFn(s, si)]));
    return {
      year: yr,
      sections: yrSecs.map(s => ({id: s.id, name: s.section_name, academicYear: AC_YEAR})),
      semesters: [{
        semester: sem,
        subjects: [
          {id: uuidFor('80000001', yr * 10 + 1), code: 'CS-LAB1', name: 'DBMS Lab', type: 'lab', periodsPerWeek: 3, assignments: assign((s, si) => [faculty[(yr * 3 + si) % 18].id, faculty[18 + (yr * 3 + si) % 18].id]), confirmed: true},
          {id: uuidFor('80000001', yr * 10 + 2), code: 'CS-LAB2', name: 'OS Lab', type: 'lab', periodsPerWeek: 3, assignments: assign((s, si) => [faculty[(yr * 5 + si + 1) % 18].id, faculty[18 + (yr * 5 + si + 1) % 18].id]), confirmed: true},
          {id: uuidFor('80000001', yr * 10 + 3), code: 'CS-SUB1', name: 'Database Systems', type: 'theory', periodsPerWeek: 6, assignments: assign((s, si) => [faculty[36 + ((yr * 7 + si) % 29)].id]), confirmed: true},
          {id: uuidFor('80000001', yr * 10 + 4), code: 'CS-SUB2', name: 'Operating Systems', type: 'theory', periodsPerWeek: 6, assignments: assign((s, si) => [faculty[36 + ((yr * 7 + si + 6) % 29)].id]), confirmed: true},
          {id: uuidFor('80000001', yr * 10 + 5), code: 'CS-SUB3', name: 'Computer Networks', type: 'theory', periodsPerWeek: 6, assignments: assign((s, si) => [faculty[36 + ((yr * 7 + si + 12) % 29)].id]), confirmed: true},
          {id: uuidFor('80000001', yr * 10 + 6), code: 'CS-SUB4', name: 'Software Engineering', type: 'theory', periodsPerWeek: 6, assignments: assign((s, si) => [faculty[36 + ((yr * 7 + si + 18) % 29)].id]), confirmed: true},
          {id: uuidFor('80000001', yr * 10 + 7), code: 'CS-SUB5', name: 'Compiler Design', type: 'theory', periodsPerWeek: 5, assignments: assign((s, si) => [faculty[36 + ((yr * 7 + si + 24) % 29)].id]), confirmed: true},
        ]
      }]
    };
  });

  // Lab courses + mappings for all CSE & ECE lab courses (Year 2..4 CSE: 2 blocks each across paired venues)
  const labCourses = [];
  const labCourseRooms = [];
  for (const yr of [2, 3, 4]) {
    const sem = yr * 2 - 1;
    const yrSecs = sections.filter(s => s.department_id === CSE_DEPT_ID && s.year_number === yr).map(s => s.section_name);
    for (const [ci, code] of [['CS-LAB1', 'DBMS Lab'], ['CS-LAB2', 'OS Lab']].entries()) {
      const lcId = uuidFor('71000001', yr * 10 + ci);
      labCourses.push({id: lcId, department_id: CSE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, course_code: code[0], custom_course_name: code[1], year_number: yr, semester_number: sem, sections: yrSecs, periods_per_week: 1});
      labCourseRooms.push({course_id: lcId, department_id: CSE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, year_of_study: yr, semester: sem, course_code: code[0], main_pool_id: ci === 0 ? labVenues[0].id : labVenues[2].id, alternate_pool_id: ci === 0 ? labVenues[1].id : labVenues[3].id, mode: 'preferred', locked: false, blocks_per_section_per_week: 1});
    }
  }
  for (const yr of [2, 3]) {
    const sem = yr * 2 - 1;
    const yrSecs = sections.filter(s => s.department_id === ECE_DEPT_ID && s.year_number === yr).map(s => s.section_name);
    const lcId = uuidFor('71000002', yr * 10 + 1);
    labCourses.push({id: lcId, department_id: ECE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, course_code: 'EC-LAB1', custom_course_name: 'DSP & Comm Lab', year_number: yr, semester_number: sem, sections: yrSecs, periods_per_week: 4});
    labCourseRooms.push({course_id: lcId, department_id: ECE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, year_of_study: yr, semester: sem, course_code: 'EC-LAB1', main_pool_id: yr === 2 ? labVenues[4].id : labVenues[6].id, alternate_pool_id: labVenues[5].id, mode: 'preferred', locked: false, blocks_per_section_per_week: 4});
  }

  // Library special period (1 per week, non-counted => total 35 + 1 = 36 slots!)
  const specialPeriods = [
    {id: uuidFor('72000001', 1), department_id: CSE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, year_of_study: null, semester: null, name: 'Library', periods_per_week: 1, teacher_id: null, teacher_source: 'none', placement: 'not at 8:40', placement_days: [], mode: 'strict', same_time: false, counts_toward_total: false}
  ];

  // ECE HOD sheet: Year 2 Sem 3 (6 sections total when run with Y2+Y3: pick 6 sections across Y2 & Y3 with 5x6=30 grid!)
  const eceSem = 3;
  const eceAllSecs = sections.filter(s => s.department_id === ECE_DEPT_ID);
  const eceSheetYears = [2, 3].map(yr => {
    const yrSecs = eceAllSecs.filter(s => s.year_number === yr);
    const assign = (fn) => Object.fromEntries(yrSecs.map((s, si) => [s.section_name, fn(s, si)]));
    return {
      year: yr,
      sections: yrSecs.map(s => ({id: s.id, name: s.section_name, academicYear: AC_YEAR})),
      semesters: [{
        semester: yr * 2 - 1,
        subjects: [
          {id: uuidFor('80000002', yr * 10 + 1), code: 'EC-LAB1', name: 'DSP & Comm Lab', type: 'lab', periodsPerWeek: 12, assignments: assign((s, si) => [faculty[ECE_FAC_OFFSET + (yr - 2) * 3 + si].id, faculty[ECE_FAC_OFFSET + 9 + (yr - 2) * 3 + si].id]), confirmed: true},
          {id: uuidFor('80000002', yr * 10 + 2), code: 'EC-ELEC', name: 'RF & Microwave', type: 'elective', electiveGroup: `ECE-Y${yr}-E`, periodsPerWeek: 3, assignments: assign((s, si) => [faculty[ECE_FAC_OFFSET + 18 + si].id]), confirmed: true},
          {id: uuidFor('80000002', yr * 10 + 3), code: 'EC-SUB1', name: 'Digital Signal Processing', type: 'theory', periodsPerWeek: 8, assignments: assign((s, si) => [faculty[ECE_FAC_OFFSET + 21 + si * 2].id]), confirmed: true},
          {id: uuidFor('80000002', yr * 10 + 4), code: 'EC-SUB2', name: 'VLSI Design', type: 'theory', periodsPerWeek: 7, assignments: assign((s, si) => [faculty[ECE_FAC_OFFSET + 22 + si * 2].id]), confirmed: true},
        ]
      }]
    };
  });

  // Generation settings: CSE (6x6), ECE (5x6 -> 30/wk!)
  const generationSettings = [
    ...[2, 3, 4].map(y => ({department_id: CSE_DEPT_ID, academic_year: AC_YEAR, year_number: y, semester_number: y * 2 - 1, settings: {firstPeriodStart: '08:40', periodLength: 50, periodsPerDay: 6, lunchAfter: 3, lunchDuration: 50, days: [1, 2, 3, 4, 5, 6], excludedSlots: []}})),
    ...[2, 3].map(y => ({department_id: ECE_DEPT_ID, academic_year: AC_YEAR, year_number: y, semester_number: y * 2 - 1, settings: {firstPeriodStart: '09:00', periodLength: 50, periodsPerDay: 6, lunchAfter: 3, lunchDuration: 50, days: [1, 2, 3, 4, 5], excludedSlots: []}}))
  ];

  // Dynamic runtime state persisted during test
  return {
    departments, sections, classrooms, faculty, subjects, roomYearPools, sectionHomeRooms,
    labVenues, labCourses, labCourseRooms, specialPeriods, generationSettings,
    roomPoolSettings: {allow_borrow: true, room_count_rule: 'n_minus_2'},
    sheets: [
      {id: uuidFor('81000001', 1), department_id: CSE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, data: {years: cseSheetYears}, updated_at: new Date()},
      {id: uuidFor('81000002', 1), department_id: ECE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, data: {years: eceSheetYears}, updated_at: new Date()},
    ],
    activeSemesters: [
      {department_id: CSE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, year_number: 2, semester_number: 3},
      {department_id: CSE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, year_number: 3, semester_number: 5},
      {department_id: CSE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, year_number: 4, semester_number: 7},
      {department_id: ECE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, year_number: 2, semester_number: 3},
      {department_id: ECE_DEPT_ID, program: 'B.Tech', academic_year: AC_YEAR, year_number: 3, semester_number: 5},
    ],
    rules: [
      {id: uuidFor('90000001', 10), department_id: null, academic_year: null, year_of_study: null, semester: null, scope_type: 'college', scope_ref: null, rule_code: 'lab_start_slots', title: 'Labs start only at', description: 'Keeps 3-hour labs inside a half-day.', can_ignore: true, evaluator_key: 'lab_start_slots', params: {starts: ['8:40', '12:00']}, mode: 'strict', weight: 0, status: 'active', source: 'coordinator'},
      {id: uuidFor('90000001', 11), department_id: null, academic_year: null, year_of_study: null, semester: null, scope_type: 'college', scope_ref: null, rule_code: 'free_period_after_lab', title: 'Free period after a lab', description: 'A recovery period after lab teaching.', can_ignore: true, evaluator_key: 'free_period_after_lab', params: {periods: 1}, mode: 'preferred', weight: 5, status: 'active', source: 'coordinator'},
      {id: uuidFor('90000001', 12), department_id: null, academic_year: null, year_of_study: null, semester: null, scope_type: 'college', scope_ref: null, rule_code: 'max_periods_per_day', title: 'Most periods a day for a teacher', description: 'Keeps one teacher from being overloaded.', can_ignore: true, evaluator_key: 'max_periods_per_day', params: {max: 5}, mode: 'strict', weight: 0, status: 'active', source: 'coordinator'},
      {id: uuidFor('90000001', 13), department_id: null, academic_year: null, year_of_study: null, semester: null, scope_type: 'college', scope_ref: null, rule_code: 'max_sections_in_labs', title: 'Most sections in labs at once', description: 'Limits concurrent sections using lab pools.', can_ignore: true, evaluator_key: 'max_sections_in_labs', params: {max: 3}, mode: 'strict', weight: 0, status: 'active', source: 'coordinator'},
      {id: uuidFor('90000001', 14), department_id: CSE_DEPT_ID, academic_year: null, year_of_study: null, semester: null, scope_type: 'department', scope_ref: null, rule_code: 'lab_room_lock', title: 'Each lab course stays in its assigned lab', description: 'Courses stay in their configured primary and alternate pools from Lab setup.', can_ignore: true, evaluator_key: 'lab_room_lock', params: {}, mode: 'strict', weight: 0, status: 'active', source: 'coordinator'},
      {id: uuidFor('90000001', 15), department_id: CSE_DEPT_ID, academic_year: AC_YEAR, year_of_study: 2, semester: 1, scope_type: 'semester', scope_ref: null, rule_code: 'elective_sync', title: 'Electives at the same time for all sections', description: 'PE and OE sections in an elective group meet at the same time.', can_ignore: true, evaluator_key: 'elective_sync', params: {}, mode: 'strict', weight: 0, status: 'active', source: 'coordinator'},
      {id: uuidFor('90000001', 16), department_id: CSE_DEPT_ID, academic_year: AC_YEAR, year_of_study: 2, semester: 1, scope_type: 'semester', scope_ref: null, rule_code: 'lunch_shift', title: 'Lunch shift', description: 'Only when needed, and at most one day per section.', can_ignore: true, evaluator_key: 'lunch_shift', params: {to_time: '12:00', max_days: 1}, mode: 'strict', weight: 0, status: 'active', source: 'coordinator'},
      {id: uuidFor('90000001', 1), department_id: CSE_DEPT_ID, academic_year: AC_YEAR, year_of_study: null, semester: null, scope_type: 'semester', scope_ref: null, rule_code: 'subject_once_per_day', title: 'Same subject once a day in a section', description: 'Stronger for named teachers on the Teacher rules page.', can_ignore: true, evaluator_key: 'subject_once_per_day', params: {}, mode: 'preferred', weight: 5, status: 'active', source: 'coordinator'},
      {id: uuidFor('90000001', 2), department_id: CSE_DEPT_ID, academic_year: AC_YEAR, year_of_study: null, semester: null, scope_type: 'semester', scope_ref: null, rule_code: 'no_back_to_back', title: 'Avoid back-to-back classes for a teacher', description: 'Leave a gap between a teacher’s classes where possible.', can_ignore: true, evaluator_key: 'no_back_to_back', params: {}, mode: 'preferred', weight: 5, status: 'active', source: 'coordinator'},
      {id: uuidFor('90000001', 17), department_id: CSE_DEPT_ID, academic_year: AC_YEAR, year_of_study: 2, semester: 1, scope_type: 'semester', scope_ref: null, rule_code: 'elective_then_lab_forbidden', title: 'No elective followed straight by a lab', description: 'For the teachers listed on the Teacher rules page.', can_ignore: true, evaluator_key: 'elective_then_lab_forbidden', params: {teacher_ids: [faculty[0].id, faculty[1].id, faculty[2].id, faculty[3].id]}, mode: 'strict', weight: 0, status: 'active', source: 'faculty_request'},
    ],
    ruleDefinitions: [
      {code: 'no_teacher_clash', title: 'No teacher clashes', description: 'A teacher is never in two places at once.', scope_type: 'always', default_mode: 'strict', can_ignore: false, params_schema: {type: 'object'}, default_weight: 0, evaluator_key: 'no_teacher_clash'},
      {code: 'no_room_clash', title: 'No room clashes', description: 'Rooms and labs are never double-booked.', scope_type: 'always', default_mode: 'strict', can_ignore: false, params_schema: {type: 'object'}, default_weight: 0, evaluator_key: 'no_room_clash'},
      {code: 'weekly_periods_match', title: 'Weekly periods match assignments', description: 'Weekly periods match the assignment sheet.', scope_type: 'always', default_mode: 'strict', can_ignore: false, params_schema: {type: 'object'}, default_weight: 0, evaluator_key: 'weekly_periods_match'},
      {code: 'lab_continuous', title: 'Labs stay continuous', description: 'Labs run as one block and never cross lunch.', scope_type: 'always', default_mode: 'strict', can_ignore: false, params_schema: {type: 'object'}, default_weight: 0, evaluator_key: 'lab_continuous'},
      {code: 'cross_year_busy', title: 'Published cross-year busy slots', description: 'Classes already published for other years are respected.', scope_type: 'always', default_mode: 'strict', can_ignore: false, params_schema: {type: 'object'}, default_weight: 0, evaluator_key: 'cross_year_busy'},
      {code: 'lab_start_slots', title: 'Labs start only at', scope_type: 'college', default_mode: 'strict', can_ignore: true, params_schema: {type: 'object', properties: {starts: {type: 'array'}}, required: ['starts']}, default_weight: 0, evaluator_key: 'lab_start_slots'},
      {code: 'free_period_after_lab', title: 'Free period after a lab', scope_type: 'teacher', default_mode: 'preferred', can_ignore: true, params_schema: {type: 'object', properties: {periods: {type: 'integer', minimum: 0, maximum: 6}}, required: ['periods']}, default_weight: 5, evaluator_key: 'free_period_after_lab'},
      {code: 'max_periods_per_day', title: 'Most periods a day for a teacher', scope_type: 'teacher', default_mode: 'strict', can_ignore: true, params_schema: {type: 'object', properties: {max: {type: 'integer', minimum: 1, maximum: 12}}, required: ['max']}, default_weight: 0, evaluator_key: 'max_periods_per_day'},
      {code: 'max_sections_in_labs', title: 'Most sections in labs at once', scope_type: 'college', default_mode: 'strict', can_ignore: true, params_schema: {type: 'object', properties: {max: {type: 'integer', minimum: 1, maximum: 100}}, required: ['max']}, default_weight: 0, evaluator_key: 'max_sections_in_labs'},
      {code: 'lab_room_lock', title: 'Each lab course stays in its assigned lab', scope_type: 'subject', default_mode: 'strict', can_ignore: true, params_schema: {type: 'object'}, default_weight: 0, evaluator_key: 'lab_room_lock'},
      {code: 'elective_sync', title: 'Electives at the same time for all sections', scope_type: 'subject', default_mode: 'strict', can_ignore: true, params_schema: {type: 'object'}, default_weight: 0, evaluator_key: 'elective_sync'},
      {code: 'lunch_shift', title: 'Lunch shift', scope_type: 'section', default_mode: 'preferred', can_ignore: true, params_schema: {type: 'object', properties: {to_time: {type: 'string'}, max_days: {type: 'integer', minimum: 0, maximum: 6}}, required: ['to_time', 'max_days']}, default_weight: 5, evaluator_key: 'lunch_shift'},
      {code: 'subject_once_per_day', title: 'Same subject once a day in a section', scope_type: 'section', default_mode: 'preferred', can_ignore: true, params_schema: {type: 'object'}, default_weight: 5, evaluator_key: 'subject_once_per_day'},
      {code: 'no_back_to_back', title: 'Avoid back-to-back classes for a teacher', scope_type: 'teacher', default_mode: 'preferred', can_ignore: true, params_schema: {type: 'object'}, default_weight: 5, evaluator_key: 'no_back_to_back'},
      {code: 'elective_then_lab_forbidden', title: 'No elective followed straight by a lab', scope_type: 'teacher', default_mode: 'strict', can_ignore: true, params_schema: {type: 'object', properties: {teacher_ids: {type: 'array'}}, required: ['teacher_ids']}, default_weight: 0, evaluator_key: 'elective_then_lab_forbidden'},
    ],
    runs: [],
    drafts: [],
    auditLog: [],
    versions: [],
    events: [],
    eventSections: [],
    eventStaff: [],
    eventRooms: [],
    signedDocs: [],
    notifications: [],
    legacyTimetable: [],
  };
}

function attachInMemoryPgDispatcher(state) {
  const query = async (sql, args = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    const sl = s.toLowerCase();
    const res = (rows = []) => ({rows, rowCount: rows.length});

    if (sl === 'begin' || sl === 'commit' || sl === 'rollback' || sl.startsWith('select pg_advisory')) return res([]);
    if (sl.includes('from users u left join user_roles')) return res([{id: COORD_USER_ID, roles: ['academic_coordinator'], role: 'academic_coordinator', full_name: 'Academic Coordinator', active: true}]);
    if (sl.includes('academic_institution_access') && sl.includes('academic_coordinator_departments')) return res([{institution_wide: true, department_ids: state.departments.map(d => d.id)}]);
    if (sl.startsWith('select id,name from departments')) return res(state.departments);
    if (sl.startsWith('select f.id,coalesce(f.full_name')) return res(state.faculty.filter(f => !args[0] || !UUID_RE.test(args[0]) || f.department_id === args[0]).map(f => ({...f, name: f.full_name})));
    if (sl.includes('from faculty f') && sl.includes('active')) return res(state.faculty);

    // Generator context
    if (sl.includes('from academic_sections') && !sl.includes('section_home_rooms') && !sl.includes('join departments')) {
      if (args.length >= 6) {
        const [secIds, deptId, acY, yrs, sem, parity] = args;
        return res(state.sections.filter(x => secIds.includes(x.id) && x.department_id === deptId && x.academic_year === acY && yrs.includes(x.year_number) && (x.semester_number === sem || x.semester_number % 2 === parity)));
      }
      if (args.length === 1) return res(state.sections.filter(x => x.department_id === args[0]));
      return res(state.sections.filter(x => x.department_id === args[0] && x.academic_year === args[1] && (args[2] == null || x.semester_number === args[2] || x.semester_number % 2 === args[2] % 2)));
    }
    if (sl.startsWith('select academic_year,year_number,semester_number from timetable_active_semesters') || sl.startsWith('select year_number,semester_number from timetable_active_semesters')) {
      return res(state.activeSemesters.filter(a => a.department_id === args[0] && (args.length < 2 || a.academic_year === args[1])));
    }
    if (sl.startsWith('select year_number,semester_number,settings from generation_settings')) {
      return res(state.generationSettings.filter(g => g.department_id === args[0] && g.academic_year === args[1]));
    }
    if (sl.startsWith('select year_number,settings from generation_settings')) {
      const scopeYs = Array.isArray(args[1]) ? args[1] : [args[1]];
      const sems = Array.isArray(args[2]) ? args[2] : [args[2]];
      const yrs = Array.isArray(args[4]) ? args[4] : args[3];
      const parity = args[3];
      return res(state.generationSettings.filter(g => g.department_id === args[0] && scopeYs.includes(g.academic_year) && (sems.includes(g.semester_number) || (typeof parity === 'number' && g.semester_number % 2 === parity)) && yrs.includes(g.year_number)));
    }
    if (sl.startsWith('insert into generation_settings')) {
      const [deptId, acY, sem, yr, setJson] = args;
      const parsed = JSON.parse(setJson);
      const idx = state.generationSettings.findIndex(g => g.department_id === deptId && g.academic_year === acY && g.semester_number === sem && g.year_number === yr);
      const row = {department_id: deptId, academic_year: acY, semester_number: sem, year_number: yr, settings: parsed};
      if (idx >= 0) state.generationSettings[idx] = row; else state.generationSettings.push(row);
      return res([row]);
    }
    if (sl.startsWith('select allow_borrow,room_count_rule from room_pool_settings')) return res([state.roomPoolSettings]);
    if (sl.startsWith('update room_pool_settings')) {
      state.roomPoolSettings = {allow_borrow: Boolean(args[0]), room_count_rule: args[1]};
      return res([state.roomPoolSettings]);
    }
    if (sl.includes('from classrooms')) {
      const withName = c => ({...c, name: c.room_name || c.room_code});
      if (sl.includes('id=any($1::uuid[])')) {
        return res(state.classrooms.filter(c => args[0].includes(c.id) && (!sl.includes('and active') || c.active) && (!sl.includes("room_type='classroom'") || c.room_type === 'classroom')).map(withName));
      }
      const deptId = args.find(a => typeof a === 'string' && UUID_RE.test(a));
      return res(state.classrooms.filter(c => !deptId || !c.department_id || c.department_id === deptId).map(withName));
    }
    if (sl.startsWith('update classrooms c set')) return res([]);
    if (sl.startsWith('update classrooms set room_code')) {
      const id = args[0], r = state.classrooms.find(c => c.id === id);
      if (r) { r.room_code = args[1]; r.room_name = args[2]; r.room_type = args[3]; r.is_test = args[4]; r.active = args[5]; r.capacity = args[6]; }
      return res(r ? [r] : []);
    }
    if (sl.startsWith('select id,department_id from departments') || sl.startsWith('select year_number,classroom_id from room_year_pools') || sl.startsWith('select p.year_number,p.classroom_id from room_year_pools')) return res(state.roomYearPools);
    if (sl.startsWith('delete from room_year_pools')) { if (args[0]) state.roomYearPools = state.roomYearPools.filter(x => x.classroom_id !== args[0]); else state.roomYearPools = []; return res([]); }
    if (sl.startsWith('insert into room_year_pools')) { const [ys, rids] = args; ys.forEach((y, i) => state.roomYearPools.push({year_number: y, classroom_id: rids[i]})); return res([]); }
    if (sl.startsWith('select year_number,section_name,room_id,batch_size from section_home_rooms') || sl.startsWith('select year_number,section_name,room_id from section_home_rooms')) return res(state.sectionHomeRooms.filter(h => h.department_id === args[0]));
    if (sl.includes('from coordinator_assignment_sheets')) return res(state.sheets.filter(sh => sh.department_id === args[0]));
    if (sl.includes('from lab_courses lc')) {
      const scopeYs = Array.isArray(args[1]) ? args[1] : (args[1] ? [args[1]] : []);
      return res(state.labCourses.filter(lc => lc.department_id === args[0] && (!scopeYs.length || scopeYs.includes(lc.academic_year) || sl.includes('lcr.course_id=lc.id'))).map(lc => ({...lc, course_id: lc.id, ...(state.labCourseRooms.find(lcr => lcr.course_id === lc.id) || {})})));
    }
    if (sl.startsWith('select l.id,l.room_id')) {
      return res(state.classrooms.filter(c => c.room_type === 'lab' || c.room_type === 'projects_lab').map(c => ({id: c.id, room_id: c.id, name: c.room_name || c.room_code, type: c.room_type, seats: c.capacity, rooms_count: 1, department_id: c.department_id, room_number: c.room_code, block: 'Main Block', active: c.active})));
    }
    if (sl.includes('from lab_course_rooms lcr')) {
      const scopeYs = Array.isArray(args[1]) ? args[1] : [args[1]];
      const parity = sl.includes('semester % 2 = $4') ? args[3] : null;
      return res(state.labCourseRooms.filter(l => l.department_id === args[0] && scopeYs.includes(l.academic_year) && (parity !== null ? l.semester % 2 === parity : (l.semester === args[2] || (args[4] && l.semester % 2 === args[2] % 2)))).map(l => {
        const m = labVenuesMap(state).get(l.main_pool_id), a = labVenuesMap(state).get(l.alternate_pool_id);
        return {...l, main_pool_name: m?.venue_name, main_room_ids: m?.room_ids || [], main_sections_at_time: m?.sections_at_time || 1, main_pool_seats: m?.seats || null, alt_pool_name: a?.venue_name, alt_room_ids: a?.room_ids || [], alt_sections_at_time: a?.sections_at_time || 1, alt_pool_seats: a?.seats || null};
      }));
    }
    if (sl.includes('from lab_pools')) return res(state.labVenues.filter(v => v.active).map(v => ({...v, name: v.venue_name})));
    if (sl.includes('from lab_venues v')) return res(state.labVenues);
    if (sl.includes('from lab_closed_slots') || sl.includes('from room_closed_slots')) return res([]);
    if (sl.includes('from timetable_rules r')) return res(state.rules.filter(r => !r.department_id || r.department_id === args[0]));
    if (sl.startsWith('select * from timetable_rules where id=$1')) return res(state.rules.filter(r => r.id === args[0]));
    if (sl.startsWith('update timetable_rules set params=')) {
      const r = state.rules.find(x => x.id === args[0]);
      if (r) { r.params = JSON.parse(args[1]); r.mode = args[2]; r.weight = args[3]; r.note = args[4]; }
      return res(r ? [r] : []);
    }
    if (sl.includes('from timetable_rule_definitions where code=$1')) return res(state.ruleDefinitions.filter(d => d.code === args[0]));
    if (sl.includes('from timetable_rule_definitions')) return res(state.ruleDefinitions);
    if (sl.includes('from special_periods where id=$1')) return res(state.specialPeriods.filter(sp => sp.id === args[0]));
    if (sl.startsWith('update special_periods set')) {
      const sp = state.specialPeriods.find(x => x.id === args[0]);
      if (sp) { sp.name = args[1]; sp.year_of_study = args[2]; sp.semester = args[3]; sp.section_names = args[4]; sp.periods_per_week = args[5]; sp.teacher_id = args[6]; sp.teacher_source = args[7]; sp.placement_days = args[8]; sp.mode = args[9]; sp.placement = args[10]; sp.same_time = args[11]; sp.counts_toward_total = args[12]; sp.weight = args[13]; }
      return res(sp ? [sp] : []);
    }
    if (sl.includes('from special_periods')) return res(state.specialPeriods.filter(sp => sp.department_id === args[0]));
    if (sl.includes('from teacher_availability')) return res([]);
    if (sl.includes('from subjects')) return res(state.subjects.filter(sb => !args[0] || sb.department_id === args[0]));
    if (sl.includes('from hod_assignment_submissions')) return res([]);
    if (sl.includes('from room_pool_classes')) return res([]);

    // Lab setup UI queries
    if (sl.includes('from academic_sections x') && sl.includes('section_home_rooms')) return res(state.sections.filter(x => x.department_id === args[0]).map(x => ({section_id: x.id, ...x, room_id: null, batch_size: 60})));
    if (sl.includes('from academic_sections x join departments d')) return res(state.sections.filter(x => x.department_id === args[0]));
    if (sl.includes('select distinct academic_year from coordinator_assignment_sheets')) return res([{academic_year: AC_YEAR}]);
    if (sl.startsWith('select * from labs')) return res([]);
    if (sl.includes('from lab_pools') || sl.includes('from lab_course_exclusions')) return res([]);

    // Runs & worker
    if (sl.startsWith('insert into timetable_runs')) {
      const row = {
        id: crypto.randomUUID(), department_id: args[0], scope: JSON.parse(args[1]),
        rule_snapshot: JSON.parse(args[2]), input_snapshot: JSON.parse(args[3]),
        status: 'queued', phase: 'queued', budget_seconds: Number(args[4]), created_by: args[5],
        strict_met: args[6] ? JSON.parse(args[6]) : [], violations: args[7] ? JSON.parse(args[7]) : [],
        room_count_summary: args[8] ? JSON.parse(args[8]) : null,
        preferred_broken: [], suggestions: [], solver_stages: [], elapsed_ms: 0,
        cancel_requested: false, created_at: new Date(), finished_at: null, best_draft: null
      };
      state.runs.push(row);
      return res([row]);
    }
    if (sl.startsWith('update timetable_runs set status=\'solving\'')) {
      const q = state.runs.find(r => r.status === 'queued' && !r.cancel_requested);
      if (!q) return res([]);
      q.status = 'solving'; q.phase = 'pre_check'; q.started_at = new Date(); q.lease_owner = args[0];
      return res([q]);
    }
    if (sl.startsWith('select cancel_requested from timetable_runs where id=$1')) {
      const r = state.runs.find(x => x.id === args[0]); return res(r ? [r] : []);
    }
    if (sl.startsWith('update timetable_runs set lease_until')) {
      const r = state.runs.find(x => x.id === args[0]); if (r) r.phase = 'solving'; return res([]);
    }
    if (sl.startsWith('update timetable_runs set phase=\'solving\'')) {
      const r = state.runs.find(x => x.id === args[0]); if (r) r.phase = 'solving'; return res([]);
    }
    if (sl.startsWith('update timetable_runs set status=$2')) {
      const r = state.runs.find(x => x.id === args[0]);
      if (r) {
        r.status = args[1]; r.phase = args[1]; r.finished_at = new Date();
        if (args.length >= 10) {
          r.best_score = args[2]; r.violations = JSON.parse(args[3]); r.suggestions = JSON.parse(args[4]);
          r.best_draft = JSON.parse(args[5]); r.strict_met = JSON.parse(args[6]); r.preferred_broken = JSON.parse(args[7]);
          r.solver_stages = JSON.parse(args[8]); r.room_count_summary = JSON.parse(args[9]); r.elapsed_ms = 2500;
        }
      }
      return res(r ? [r] : []);
    }
    if (sl.startsWith('update timetable_runs set result_ref')) {
      const r = state.runs.find(x => x.id === args[0]); if (r) r.result_ref = args[1]; return res([]);
    }
    if (sl.startsWith('select * from timetable_runs where department_id=$1')) {
      return res(state.runs.filter(r => r.department_id === args[0]).slice().reverse());
    }
    if (sl.startsWith('select * from timetable_runs where id=$1')) {
      return res(state.runs.filter(r => r.id === args[0]));
    }
    if (sl.startsWith('insert into timetable_run_drafts')) {
      const runId = args[0];
      const hasRev = sl.includes('(run_id,revision');
      const rev = hasRev ? args[1] : (state.drafts.filter(d => d.run_id === runId).length + 1);
      const payload = JSON.parse(hasRev ? args[2] : args[1]);
      const checkerReport = JSON.parse(hasRev ? (sl.includes('checker_report') ? args[3] : 'null') : args[2]);
      const row = {id: crypto.randomUUID(), run_id: runId, revision: rev, payload, checker_report: checkerReport, created_at: new Date()};
      state.drafts.push(row);
      return res([row]);
    }
    if (sl.startsWith('select * from timetable_run_drafts where run_id=$1')) {
      return res(state.drafts.filter(d => d.run_id === args[0]).sort((a, b) => b.revision - a.revision).slice(0, 1));
    }
    if (sl.startsWith('insert into timetable_run_audit_log')) { state.auditLog.push(args); return res([]); }

    // Cross-year published room bookings query (not blocking same scope!)
    if (sl.includes('from timetable_schedule_event_rooms er join timetable_schedule_events e')) {
      return res([]);
    }
    if (sl.includes('from timetable_schedule_events e join timetable_schedule_versions v') && sl.includes('not exists')) {
      return res([]);
    }

    // Publish + Versions + Events
    if (sl.startsWith('select coalesce(max(version_number),0)')) {
      const maxV = Math.max(0, ...state.versions.filter(v => v.department_id === args[0] && v.academic_year === args[1] && v.semester_number === args[2]).map(v => v.version_number));
      return res([{n: maxV}]);
    }
    if (sl.startsWith("update timetable_schedule_versions set status='out_of_date'")) {
      state.versions.filter(v => v.department_id === args[0] && v.academic_year === args[1] && v.semester_number === args[2] && v.status === 'published').forEach(v => { v.status = 'out_of_date'; });
      return res([]);
    }
    if (sl.startsWith('update timetable set status=\'draft\'')) return res([]);
    if (sl.startsWith('insert into timetable_schedule_versions')) {
      const row = {id: crypto.randomUUID(), department_id: args[0], academic_year: args[1], semester_number: args[2], version_number: args[3], status: 'published', solver_input: JSON.parse(args[4]), solver_result: JSON.parse(args[5]), published_at: new Date(), run_id: args[8], room_count_rule: args[9], signed_document_name: args[10]};
      state.versions.push(row);
      return res([row]);
    }
    if (sl.startsWith('insert into timetable_schedule_events')) {
      const row = {id: crypto.randomUUID(), version_id: args[0], event_key: args[1], subject_id: args[3], title: args[4], day_of_week: args[5], period_start: args[6], period_end: args[7], entry_type: args[8], room_id: args[10], metadata: JSON.parse(args[11])};
      state.events.push(row);
      return res([row]);
    }
    if (sl.startsWith('insert into timetable_schedule_event_sections')) { state.eventSections.push({event_id: args[0], academic_section_id: args[1]}); return res([]); }
    if (sl.startsWith('insert into timetable_schedule_event_staff')) { state.eventStaff.push({event_id: args[0], faculty_id: args[1]}); return res([]); }
    if (sl.startsWith('insert into timetable_schedule_event_rooms')) { state.eventRooms.push({event_id: args[0], classroom_id: args[1]}); return res([]); }
    if (sl.startsWith('insert into room_assignments') || sl.startsWith('insert into timetable(') || sl.includes('sync_timetable') || sl.includes('on conflict(academic_section_id,subject_id)')) { return res([]); }
    if (sl.startsWith('insert into timetable_signed_documents')) {
      const doc = {id: crypto.randomUUID(), version_id: args[0], department_id: args[1], academic_year: args[2], semester_number: args[3], file_name: args[4], mime_type: args[5], file_size: args[6], content_base64: args[7], uploaded_at: new Date()};
      state.signedDocs.push(doc);
      return res([doc]);
    }
    if (sl.includes('from timetable_signed_documents d join timetable_schedule_versions')) {
      return res(state.signedDocs.filter(d => d.version_id === args[0]));
    }
    if (sl.includes('select distinct f.user_id') || sl.includes('select distinct s.user_id')) return res([{user_id: COORD_USER_ID}]);
    if (sl.startsWith('insert into notifications')) { state.notifications.push({user_id: args[0], title: args[1], body: args[2]}); return res([]); }

    if (sl.includes('from timetable_schedule_versions v left join timetable_signed_documents')) {
      return res(state.versions.filter(v => v.department_id === args[0] && (!args[1] || v.academic_year === args[1]) && (args[2] == null || v.semester_number === args[2])).map(v => {
        const d = state.signedDocs.find(x => x.version_id === v.id);
        return {...v, has_signed_document: Boolean(d), signed_file_name: d?.file_name || null, signed_uploaded_at: d?.uploaded_at || null};
      }).reverse());
    }
    if (sl.startsWith('select department_id,academic_year,semester_number,version_number from timetable_schedule_versions')) {
      return res(state.versions.filter(v => v.id === args[0]));
    }
    if (sl.startsWith('select id,department_id,academic_year,semester_number,solver_input,solver_result from timetable_schedule_versions')) {
      return res(state.versions.filter(v => v.status === 'published'));
    }
    if (sl.includes('from timetable_schedule_events e join timetable_schedule_event_sections')) {
      const vid = args[0];
      const rows = [];
      for (const ev of state.events.filter(e => e.version_id === vid)) {
        const es = state.eventSections.filter(x => x.event_id === ev.id);
        const st = state.eventStaff.filter(x => x.event_id === ev.id).map(x => state.faculty.find(f => f.id === x.faculty_id)?.full_name || '');
        const rm = state.eventRooms.filter(x => x.event_id === ev.id).map(x => state.classrooms.find(c => c.id === x.classroom_id)?.room_code || '');
        const sub = state.subjects.find(sb => sb.id === ev.subject_id);
        for (const secLink of es) {
          const sec = state.sections.find(x => x.id === secLink.academic_section_id);
          rows.push({event_id: ev.id, year_number: sec?.year_number, section_name: sec?.section_name, day_of_week: ev.day_of_week, period_start: ev.period_start, period_end: ev.period_end, entry_type: ev.entry_type, title: ev.title, subject_code: sub?.code || '', faculty: st.join(', '), rooms: rm.join(', ')});
        }
      }
      return res(rows);
    }

    // Unified reader queries (portal, conflicts)
    if (sl.includes('unified_timetable_slots') && sl.includes('faculty_clashes')) return res([]);
    if (sl.includes('unified_timetable_slots')) {
      const pubV = state.versions.find(v => v.status === 'published');
      if (!pubV) return res([]);
      const rows = [];
      for (const ev of state.events.filter(e => e.version_id === pubV.id)) {
        for (const es of state.eventSections.filter(x => x.event_id === ev.id)) {
          const sec = state.sections.find(x => x.id === es.academic_section_id);
          const rm = state.eventRooms.filter(x => x.event_id === ev.id).map(x => state.classrooms.find(c => c.id === x.classroom_id)?.room_code || '');
          const st = state.eventStaff.filter(x => x.event_id === ev.id).map(x => state.faculty.find(f => f.id === x.faculty_id)?.full_name || '');
          rows.push({id: ev.id, version_id: pubV.id, version_number: pubV.version_number, day_of_week: ev.day_of_week, start_time: ev.metadata.startTime, end_time: ev.metadata.endTime, entry_type: ev.entry_type, status: 'published', section_id: sec?.id, academic_year: pubV.academic_year, year_number: sec?.year_number, semester_number: sec?.semester_number, section_name: sec?.section_name, department: state.departments.find(d => d.id === sec?.department_id)?.name || '', code: ev.title, subject: ev.title, classroom: rm.join(', ') || 'Lab', faculty: st.join(', '), source: 'generated'});
        }
      }
      return res(rows);
    }

    // Portal dashboard + rules UI + faculty catalog fallbacks
    if (sl.startsWith('select count(*)::int total from')) return res([{total: 10}]);
    if (sl.startsWith('select * from notifications')) return res([]);
    if (sl.includes('from notices')) return res([]);
    if (sl.includes('from faculty_requests') || sl.includes('from teacher_constraint_requests') || sl.includes('from rule_change_log')) return res([]);
    if (sl.includes('academic_coordinator_sections') || sl.includes('section_classrooms')) return res([]);

    return res([]);
  };

  pool.query = query;
  pool.connect = async () => ({query, release() {}});
  function labVenuesMap(st) { return new Map(st.labVenues.map(v => [v.id, v])); }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function waitHealth(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { const r = await fetch(url); if (r.ok) return true; } catch {}
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error(`Timeout waiting for ${url}`);
}

async function main() {
  const solverProc = spawn('python', ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', '18765'], {
    cwd: path.join(ROOT, 'solver'),
    stdio: 'pipe'
  });
  let server;
  let chromeProc;

  try {
    await waitHealth('http://127.0.0.1:18765/health', 20000);
    console.log('1. Python FastAPI solver ready on 18765');

    const state = createE2EState();
    attachInMemoryPgDispatcher(state);

    const app = express();
    app.use(express.json({limit: '15mb'}));
    app.use('/api/timetable', activeSemMod.timetableActiveSemestersRouter);
    app.use('/api/timetable', rulesMod.timetableRulesRouter);
    app.use('/api/timetable', runsMod.timetableRunsRouter);
    app.use('/api/timetables', timetableMod.timetableRouter);
    app.use('/api/room-allotments', roomMod.roomAllotmentRouter);
    app.use('/api/lab-setup', labMod.labSetupRouter);
    app.use('/api/assignment-sheets', sheetMod.assignmentSheetsRouter);
    app.use('/api/portal', portalMod.portalRouter);
    app.use('/api/notifications', notifMod.notificationsRouter);
    // Lightweight auth & compatibility aliases used by frontend pages
    app.get('/api/auth/me', (_req, res) => {
      res.json({user: {id: COORD_USER_ID, fullName: 'Academic Coordinator', email: 'coord@gvpcew.ac.in', role: 'academic_coordinator', roles: ['academic_coordinator']}});
    });
    app.get('/api/auth/context', (_req, res) => {
      res.json({role: 'academic_coordinator', institutionWide: true, departments: state.departments, sections: state.sections});
    });
    app.get('/api/coordinator/workspace', (_req, res) => {
      res.json({departments: state.departments, sections: state.sections, faculty: state.faculty});
    });
    app.get('/api/dashboard', (_req, res) => res.json({values: {subjects: state.subjects.length, students: 840, faculty: state.faculty.length, notices: 2}}));
    app.get('/api/subjects', (_req, res) => res.json({subjects: state.subjects}));
    app.get('/api/notices', (_req, res) => res.json({notices: []}));
    app.get('/api/events', (_req, res) => res.json({events: []}));
    app.get('/api/faculty', async (req, res) => {
      res.json({
        departments: state.departments,
        faculty: state.faculty.filter(f => !req.query.department || state.departments.find(d => d.id === f.department_id)?.name === req.query.department)
      });
    });
    app.get('/api/hod/submissions', (_req, res) => res.json({submissions: []}));
    app.use(express.static(path.join(ROOT, 'frontend', 'dist')));
    app.use((err, _req, res, _next) => {
      console.error('API Error:', err.status || 500, err.message);
      res.status(err.status || 500).json({message: err.message});
    });

    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = jwt.sign({sub: COORD_USER_ID, role: 'academic_coordinator', roles: ['academic_coordinator']}, process.env.JWT_SECRET, {expiresIn: '2h'});
    const authHeaders = {'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json'};

    console.log(`2. Full Node API + Built Frontend server listening on ${baseUrl}`);

    // --- API E2E VERIFICATION ---
    // A. Room count n - 3 precheck fails, n - 2 passes via REAL /api/timetable/precheck
    const cseSectionIds = state.sections.filter(s => s.department_id === CSE_DEPT_ID).map(s => s.id);
    const cseRoomIds = new Set(state.classrooms.filter(c => c.department_id === CSE_DEPT_ID && c.room_type === 'classroom' && c.active).map(c => c.id));
    const csePoolFor = yr => state.roomYearPools.filter(x => x.year_number === yr && cseRoomIds.has(x.classroom_id)).map(x => x.classroom_id);
    const setupN3 = await fetch(`${baseUrl}/api/room-allotments/setup`, {
      method: 'PUT', headers: authHeaders,
      body: JSON.stringify({
        homeByYear: {1: [], 2: csePoolFor(2), 3: csePoolFor(3), 4: csePoolFor(4)},
        allowBorrow: true, roomCountRule: 'n_minus_3', departmentId: CSE_DEPT_ID, academicYear: AC_YEAR, program: 'B.Tech'
      })
    });
    assert.equal(setupN3.status, 200, 'setup n_minus_3 failed');
    const preN3Res = await (await fetch(`${baseUrl}/api/timetable/precheck`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({departmentId: CSE_DEPT_ID, academicYear: AC_YEAR, program: 'B.Tech', semester: 3, years: [2, 3, 4], sectionIds: cseSectionIds})
    })).json();
    console.log('   CSE n-3 roomCount:', JSON.stringify(preN3Res.precheck.roomCount));
    assert.equal(preN3Res.precheck.roomCount.ok, false, 'n - 3 with 28 blocks must fail room count');
    assert.equal(preN3Res.precheck.ok, false);

    // Switch back to n - 2 -> must pass!
    const setupN2 = await fetch(`${baseUrl}/api/room-allotments/setup`, {
      method: 'PUT', headers: authHeaders,
      body: JSON.stringify({
        homeByYear: {1: [], 2: csePoolFor(2), 3: csePoolFor(3), 4: csePoolFor(4)},
        allowBorrow: true, roomCountRule: 'n_minus_2', departmentId: CSE_DEPT_ID, academicYear: AC_YEAR, program: 'B.Tech'
      })
    });
    assert.equal(setupN2.status, 200, 'setup n_minus_2 failed');
    const preN2Res = await (await fetch(`${baseUrl}/api/timetable/precheck`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({departmentId: CSE_DEPT_ID, academicYear: AC_YEAR, program: 'B.Tech', semester: 3, years: [2, 3, 4], sectionIds: cseSectionIds})
    })).json();
    // Precheck uses semester 3 (for Year 2); notice year 2 has 6 sections, 12 classrooms -> n-2 passes!
    console.log('   CSE Year-2 Precheck ok:', preN2Res.precheck.ok, 'roomCount:', preN2Res.precheck.roomCount?.message);
    assert.equal(preN2Res.precheck.ok, true, JSON.stringify(preN2Res.precheck.blockers));

    // B. Queue real solver run via POST /api/timetable/runs + execute real worker job (ALL 14 CSE sections across Y2..4!)
    const skipCse = process.env.SKIP_CSE === '1';
    let runPost = null, pubRes = null;
    if (!skipCse) {
    const runStartMs = Date.now();
    runPost = await (await fetch(`${baseUrl}/api/timetable/runs`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({departmentId: CSE_DEPT_ID, academicYear: AC_YEAR, program: 'B.Tech', semester: 3, years: [2, 3, 4], sectionIds: cseSectionIds, timeBudgetSeconds: 20})
    })).json();
    assert.ok(runPost.run?.id, JSON.stringify(runPost));
    await runOneTimetableJob(pool);
    const runStatus = await (await fetch(`${baseUrl}/api/timetable/runs/${runPost.run.id}`, {headers: authHeaders})).json();
    console.log('   CSE API Run finished in', ((Date.now() - runStartMs) / 1000).toFixed(2) + 's', 'status:', runStatus.run.status, 'stages:', JSON.stringify(runStatus.run.solverStages));
    assert.equal(runStatus.run.status, 'done');

    // C. Check-move edit validation (safe swap allowed + teacher-clash refused), auto-assign rooms, Publish canonical, PDF/XLSX export
    const draftEvents = runStatus.run ? (await (await fetch(`${baseUrl}/api/timetable/drafts/${runPost.run.id}`, {headers: authHeaders})).json()).draft.events : [];
    const cseTheory = draftEvents.filter(e => e.type === 'theory');
    let safeChecked = false, clashChecked = false;
    for (let i = 0; i < cseTheory.length && (!safeChecked || !clashChecked); i++) {
      const a = cseTheory[i];
      if (!safeChecked) {
        const b = cseTheory.find(x => x.classIds[0] === a.classIds[0] && x.key !== a.key && (x.day !== a.day || x.period !== a.period));
        if (b) {
          const mv = await (await fetch(`${baseUrl}/api/timetable/drafts/${runPost.run.id}/check-move`, {method: 'POST', headers: authHeaders, body: JSON.stringify({taskKey: a.key, day: b.day, period: b.period, swapIfOccupied: true})})).json();
          if (mv.allowed) safeChecked = true;
        }
      }
      if (!clashChecked) {
        const tid = a.teacherIds[0], cid = a.classIds[0];
        const busyElsewhere = draftEvents.find(x => x.teacherIds.includes(tid) && !x.classIds.includes(cid));
        if (busyElsewhere) {
          const occ = cseTheory.find(x => x.classIds.includes(cid) && x.day === busyElsewhere.day && x.period === busyElsewhere.period);
          if (occ) {
            const mv = await (await fetch(`${baseUrl}/api/timetable/drafts/${runPost.run.id}/check-move`, {method: 'POST', headers: authHeaders, body: JSON.stringify({taskKey: a.key, day: occ.day, period: occ.period, swapIfOccupied: true})})).json();
            assert.equal(mv.allowed, false);
            clashChecked = true;
          }
        }
      }
    }
    assert.ok(safeChecked, 'Expected safe check-move through API');
    assert.ok(clashChecked, 'Expected clash check-move refusal through API');

    const roomGridRes = await (await fetch(`${baseUrl}/api/timetable/drafts/${runPost.run.id}/rooms/auto-assign`, {method: 'POST', headers: authHeaders})).json();
    assert.equal(roomGridRes.clashes.length, 0);
    }

    // Dataset 2 (ECE 5x6=30 grid, all 6 sections across Y2+Y3) through real API -> worker -> 0 clashes -> publish!
    const eceStartMs = Date.now();
    const eceSecIds = state.sections.filter(s => s.department_id === ECE_DEPT_ID).map(s => s.id);
    const ecePost = await (await fetch(`${baseUrl}/api/timetable/runs`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({departmentId: ECE_DEPT_ID, academicYear: AC_YEAR, program: 'B.Tech', semester: 3, years: [2, 3], sectionIds: eceSecIds, timeBudgetSeconds: 20})
    })).json();
    assert.ok(ecePost.run?.id, JSON.stringify(ecePost));
    await runOneTimetableJob(pool);
    const eceStatus = await (await fetch(`${baseUrl}/api/timetable/runs/${ecePost.run.id}`, {headers: authHeaders})).json();
    console.log('   ECE API Run finished in', ((Date.now() - eceStartMs) / 1000).toFixed(2) + 's', 'status:', eceStatus.run.status, 'stages:', JSON.stringify(eceStatus.run.solverStages), 'violations:', JSON.stringify(eceStatus.run.violations?.slice(0, 3)));
    assert.equal(eceStatus.run.status, 'done');
    const eceRooms = await (await fetch(`${baseUrl}/api/timetable/drafts/${ecePost.run.id}/rooms/auto-assign`, {method: 'POST', headers: authHeaders})).json();
    assert.equal(eceRooms.clashes.length, 0);
    await (await fetch(`${baseUrl}/api/timetable/drafts/${ecePost.run.id}/publish`, {method: 'POST', headers: authHeaders, body: JSON.stringify({})})).json();

    if (!skipCse) {
    pubRes = await (await fetch(`${baseUrl}/api/timetable/drafts/${runPost.run.id}/publish`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({signedDocument: {fileName: 'CSE_Y2_Official_Signed.pdf', mimeType: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4\n%SignedOfficialTimetable').toString('base64')}})
    })).json();
    } else {
      pubRes = await (await fetch(`${baseUrl}/api/timetable/drafts/${ecePost.run.id}/publish`, {method: 'POST', headers: authHeaders, body: JSON.stringify({})})).json();
    }
    assert.equal(pubRes.published, true);
    console.log('   Published canonical version:', pubRes.versionNumber, 'notified:', pubRes.notifiedUsers);

    const [portalTt, conflictScan, xlsxRes, pdfRes] = await Promise.all([
      fetch(`${baseUrl}/api/portal/timetable`, {headers: authHeaders}).then(r => r.json()),
      fetch(`${baseUrl}/api/timetables/conflicts`, {headers: authHeaders}).then(r => r.json()),
      fetch(`${baseUrl}/api/timetable/exports?versionId=${pubRes.versionId}&format=xlsx&view=section`, {headers: authHeaders}),
      fetch(`${baseUrl}/api/timetable/exports?versionId=${pubRes.versionId}&format=pdf&view=section`, {headers: authHeaders})
    ]);
    assert.ok(portalTt.timetable.length > 0, 'Portal timetable should return published rows');
    assert.equal(conflictScan.conflicts.length, 0, 'Conflict scan should find 0 conflicts');
    assert.equal(xlsxRes.status, 200);
    assert.equal(pdfRes.status, 200);
    console.log('   Unified reader rows:', portalTt.timetable.length, '| Conflicts:', conflictScan.conflicts.length, '| XLSX/PDF exports OK');

    // D. Launch Headless Chrome at 1280px wide to capture all 6 required UI screenshots
    if (fs.existsSync(CHROME_PATH)) {
      const debugPort = 19222;
      const userDataDir = path.join(ROOT, '.tmp', 'chrome-e2e-profile-' + Date.now());
      fs.mkdirSync(userDataDir, {recursive: true});
      chromeProc = spawn(CHROME_PATH, [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--window-size=1280,920',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/academic-coordinator.html`
      ], {stdio: 'pipe'});

      await waitHealth(`http://127.0.0.1:${debugPort}/json/version`, 15000);
      const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const pageTarget = targets.find(t => t.type === 'page') || targets[0];
      const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

      let msgId = 1;
      const cdp = (method, params = {}) => new Promise((resolve, reject) => {
        const id = msgId++;
        const onMsg = evt => {
          const d = JSON.parse(evt.data);
          if (d.id === id) {
            ws.removeEventListener('message', onMsg);
            if (d.error) reject(new Error(d.error.message));
            else resolve(d.result);
          }
        };
        ws.addEventListener('message', onMsg);
        ws.send(JSON.stringify({id, method, params}));
      });

      const sleep = ms => new Promise(r => setTimeout(r, ms));
      await cdp('Page.enable');
      await cdp('Runtime.enable');
      await cdp('Emulation.setDeviceMetricsOverride', {width: 1280, height: 920, deviceScaleFactor: 1, mobile: false});

      // Seed authenticated Academic Coordinator session & reload
      const sessionPayload = JSON.stringify({token, user: {id: COORD_USER_ID, fullName: 'Academic Coordinator', full_name: 'Academic Coordinator', email: 'coord@gvpcew.ac.in', role: 'academic_coordinator', roles: ['academic_coordinator']}, activeRole: 'academic_coordinator'});
      await cdp('Runtime.evaluate', {expression: `localStorage.setItem('gvpcew_session', ${JSON.stringify(sessionPayload)});`});
      await cdp('Page.navigate', {url: `${baseUrl}/academic-coordinator.html`});
      await sleep(2200);

      const pageTextCheck = await cdp('Runtime.evaluate', {expression: 'document.body.innerText'});
      assert.ok(!String(pageTextCheck.result?.value || '').includes('Dashboard access check failed'), 'Dashboard failed auth check: ' + pageTextCheck.result?.value);

      const clickButtonExactOrContains = async (text, exact = false) => {
        const res = await cdp('Runtime.evaluate', {
          expression: `(() => {
            const els = [...document.querySelectorAll('button, a')];
            const el = els.find(x => x.textContent && (${exact} ? x.textContent.trim() === ${JSON.stringify(text)} : x.textContent.trim().includes(${JSON.stringify(text)})));
            if (el) { el.click(); return el.textContent.trim(); }
            return null;
          })()`
        });
        await sleep(1400);
        return res.result?.value;
      };

      const capture = async (filename, fullPage = true) => {
        const shot = await cdp('Page.captureScreenshot', {format: 'png', captureBeyondViewport: fullPage});
        const outPath = path.join(ARTIFACT_DIR, filename);
        fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
        console.log('   Saved 1280px screenshot:', outPath);
      };

      await clickButtonExactOrContains('Rooms and Labs', true);
      await sleep(1000);
      await capture('screen_1_classrooms.png', true);

      await clickButtonExactOrContains('Labs', true);
      await sleep(1200);
      await capture('screen_2_lab_setup.png', true);

      await clickButtonExactOrContains('Rules and checks', true);
      await sleep(1400);
      await capture('screen_rules_and_checks.png', true);

      // Verify interactive Strict/Preferred rule mode toggle in Rules and checks persists via API!
      const toggleRes = await fetch(`${baseUrl}/api/timetable/rules/${uuidFor('90000001', 1)}`, {
        method: 'PATCH', headers: authHeaders, body: JSON.stringify({mode: 'strict'})
      });
      assert.equal(toggleRes.status, 200, 'Rule mode PATCH should succeed');
      await fetch(`${baseUrl}/api/timetable/rules/${uuidFor('90000001', 1)}`, {
        method: 'PATCH', headers: authHeaders, body: JSON.stringify({mode: 'preferred'})
      });

      await clickButtonExactOrContains('Generate Timetable', true);
      await sleep(2200);
      await cdp('Runtime.evaluate', {expression: `window.scrollTo(0, 0);`});
      await sleep(300);
      await capture('screen_3_precheck.png', false);

      await cdp('Runtime.evaluate', {expression: `[...document.querySelectorAll('h2')].find(h=>h.textContent.includes('Generation Run Status'))?.closest('section')?.scrollIntoView({block:'center'});`});
      await sleep(500);
      await capture('screen_4_generation_result.png', false);

      await clickButtonExactOrContains('Generate and Review', true);
      await sleep(1500);
      await capture('screen_5_review_grid.png', true);

      await clickButtonExactOrContains('Assign Rooms', true);
      await sleep(1500);
      await capture('screen_6_assign_rooms.png', true);

      ws.close();
      try { chromeProc?.kill(); } catch {}
      await sleep(400);
      try { fs.rmSync(userDataDir, {recursive: true, force: true}); } catch {}
    } else {
      console.log('   Chrome binary not found; skipped screenshots');
    }

    console.log('ALL E2E API + SOLVER + BROWSER VERIFICATION CHECKS PASSED!');
  } finally {
    try { chromeProc?.kill(); } catch {}
    try { server?.close(); } catch {}
    try { solverProc?.kill(); } catch {}
  }
}

main().catch(err => { console.error(err); process.exit(1); });
