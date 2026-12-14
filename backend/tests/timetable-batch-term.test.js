import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {
  activeSemesterFor,
  batchYearOfStudy,
  normalizeTerm,
  parseAcademicYearSpan,
  resolveBatchesForTerm
} from '../src/services/timetableBatchTerm.js';

process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:5432/test';
process.env.JWT_SECRET ||= 'test-only-secret-with-at-least-32-characters';

const { pool } = await import('../src/config/db.js');
const { env } = await import('../src/config/env.js');
const { createApp } = await import('../src/app.js');

test.after(async () => {
  await pool.end();
});

test('batchYearOfStudy computes dynamic year of study for 4-year cohorts in 2026-2027', () => {
  assert.deepEqual(parseAcademicYearSpan('2024-2028'), { start: 2024, end: 2028, span: 4 });
  assert.equal(batchYearOfStudy('2026-2030', '2026-2027'), 1);
  assert.equal(batchYearOfStudy('2025-2029', '2026-2027'), 2);
  assert.equal(batchYearOfStudy('2024-2028', '2026-2027'), 3);
  assert.equal(batchYearOfStudy('2023-2027', '2026-2027'), 4);
  assert.equal(batchYearOfStudy('2022-2026', '2026-2027'), null);
  assert.equal(batchYearOfStudy('2026-2027', '2026-2027'), 'all');
});

test('activeSemesterFor derives odd and even active semesters from year of study', () => {
  assert.equal(normalizeTerm('EVEN'), 'even');
  assert.equal(normalizeTerm(6), 'even');
  assert.equal(normalizeTerm(5), 'odd');
  assert.equal(activeSemesterFor(1, 'odd'), 1);
  assert.equal(activeSemesterFor(1, 'even'), 2);
  assert.equal(activeSemesterFor(3, 'odd'), 5);
  assert.equal(activeSemesterFor(3, 'even'), 6);
  assert.equal(activeSemesterFor(4, 'even'), 8);
});

test('resolveBatchesForTerm extracts only active semester courses for matching batches', () => {
  const sheet2024 = {
    id: 'sheet-2024',
    academic_year: '2024-2028',
    program: 'B.Tech CSE',
    data: {
      years: [
        { year: 3, semesters: [
          { semester: 5, subjects: [{ code: 'OLD5', name: 'Old Sem 5' }] },
          { semester: 6, subjects: [{ code: 'CNS', name: 'CNS' }, { code: 'OOSE', name: 'OOSE' }] }
        ] }
      ]
    }
  };
  const sheet2025 = {
    id: 'sheet-2025',
    academic_year: '2025-2029',
    program: 'B.Tech CSE',
    data: { years: [{ year: 2, semesters: [{ semester: 4, subjects: [] }] }] }
  };
  const sections = [
    { id: 'sec-3a', year_number: 3, semester_number: 6, section_name: 'A' },
    { id: 'sec-2a', year_number: 2, semester_number: 4, section_name: 'A' }
  ];

  const resolved = resolveBatchesForTerm({
    sheets: [sheet2024, sheet2025],
    academicYear: '2026-2027',
    term: 'even',
    sections
  });

  assert.equal(resolved.term, 'even');
  assert.deepEqual(resolved.activeSemesters, { 2: 4, 3: 6 });
  const y3 = resolved.batches.find(b => b.yearOfStudy === 3);
  const y2 = resolved.batches.find(b => b.yearOfStudy === 2);
  assert.equal(y3.batchAcademicYear, '2024-2028');
  assert.equal(y3.activeSemester, 6);
  assert.equal(y3.courseCount, 2);
  assert.equal(y3.subjects[0].code, 'CNS');
  assert.equal(y2.batchAcademicYear, '2025-2029');
  assert.equal(y2.activeSemester, 4);
  assert.equal(y2.courseCount, 0);
  assert.equal(y2.hasCourses, false);
});

test('GET /api/timetable/versions falls back cleanly if timetable_signed_documents is missing (42P01)', async t => {
  const origQuery = pool.query;
  const deptId = '8b4b4fb4-5f2e-4b64-94d9-a7cbaee37999';
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  pool.query = async sql => {
    const sl = sql.toLowerCase();
    if (sl.includes('from users u left join user_roles')) {
      return { rows: [{ id: userId, full_name: 'Coord', email: 'coord@gvpcew.ac.in', role: 'academic_coordinator', roles: ['academic_coordinator'] }] };
    }
    if (sl.includes('academic_institution_access')) {
      return { rows: [{ institution_wide: true, department_ids: [deptId] }] };
    }
    if (sl.includes('left join timetable_signed_documents')) {
      throw Object.assign(new Error('relation "timetable_signed_documents" does not exist'), { code: '42P01' });
    }
    if (sl.includes('from timetable_schedule_versions')) {
      return { rows: [{ id: '11111111-1111-4111-8111-111111111111', department_id: deptId, academic_year: '2026-2027', semester_number: 6, version_number: 1, status: 'published', has_signed_document: false }] };
    }
    return { rows: [], rowCount: 0 };
  };
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    pool.query = origQuery;
    await new Promise(resolve => server.close(resolve));
  });

  const token = jwt.sign({ sub: userId }, env.jwtSecret, { expiresIn: '5m' });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/timetable/versions?departmentId=${deptId}&academicYear=2026-2027&semester=6`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Portal-Role': 'academic_coordinator' }
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.versions.length, 1);
  assert.equal(body.versions[0].has_signed_document, false);
});

test('GET /api/timetable/generator-context maps cohort batch 2024-2028 to Year 3 Sem 6 in 2026-2027 even term', async t => {
  const origQuery = pool.query;
  const deptId = '8b4b4fb4-5f2e-4b64-94d9-a7cbaee37999';
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  pool.query = async sql => {
    const sl = sql.toLowerCase();
    if (sl.includes('from users u left join user_roles')) {
      return { rows: [{ id: userId, full_name: 'Coord', email: 'coord@gvpcew.ac.in', role: 'academic_coordinator', roles: ['academic_coordinator'] }] };
    }
    if (sl.includes('academic_institution_access')) {
      return { rows: [{ institution_wide: true, department_ids: [deptId] }] };
    }
    if (sl.includes('from academic_sections')) {
      return {
        rows: [
          // Academic section uses the cohort key; the wizard request uses the calendar year.
          { id: '22222222-2222-4222-8222-222222222221', year_number: 3, semester_number: 6, section_name: 'A', academic_year: '2024-2028' },
          { id: '22222222-2222-4222-8222-222222222222', year_number: 3, semester_number: 5, section_name: 'A', academic_year: '2026-2027' }
        ]
      };
    }
    if (sl.includes('from coordinator_assignment_sheets')) {
      return {
        rows: [
          {
            id: 'sheet-2024',
            program: 'B.Tech CSE',
            academic_year: '2024-2028',
            updated_at: new Date(),
            data: {
              years: [
                {
                  year: 3,
                  semesters: [
                    { semester: 5, subjects: [{ code: 'CS501', name: 'Sem 5 Subject' }] },
                    { semester: 6, subjects: [{ code: '24CT33', name: 'CNS Lab' }, { code: '24CT34', name: 'OOSE' }] }
                  ]
                }
              ]
            }
          }
        ]
      };
    }
    if (sl.includes('from room_pool_settings')) {
      return { rows: [{ allow_borrow: true, room_count_rule: 'n_minus_2' }] };
    }
    return { rows: [], rowCount: 0 };
  };
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    pool.query = origQuery;
    await new Promise(resolve => server.close(resolve));
  });

  const token = jwt.sign({ sub: userId }, env.jwtSecret, { expiresIn: '5m' });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/timetable/generator-context?departmentId=${deptId}&academicYear=2026-2027&program=B.Tech&term=even`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Portal-Role': 'academic_coordinator' }
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.term, 'even');
  assert.equal(body.sections.length, 1);
  assert.equal(body.sections[0].semester_number, 6);
  assert.equal(body.sections[0].batchAcademicYear, '2024-2028');
  assert.equal(body.sections[0].activeSemester, 6);
  assert.equal(body.batches.length, 1);
  assert.equal(body.batches[0].batchAcademicYear, '2024-2028');
  assert.equal(body.batches[0].yearOfStudy, 3);
  assert.equal(body.batches[0].activeSemester, 6);
  assert.equal(body.batches[0].courseCount, 2);
});
