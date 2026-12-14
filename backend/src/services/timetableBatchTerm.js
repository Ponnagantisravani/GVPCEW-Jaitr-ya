/**
 * Batch + Term active semester resolution for coordinator HOD sheets, Lab setup,
 * pre-check, wizard, and solver inputs.
 *
 * Rules:
 * - An HOD Assignment Sheet belongs to a programme batch (e.g. "2024-2028") and
 *   contains all semesters of the programme (Years I–IV, Sem I–VIII).
 * - For calendar academic year A (start year Ay) and term T ('odd' | 'even'):
 *     year_of_study = Ay - batch_start_year + 1   (1 <= y <= 4)
 *     active_semester = (year_of_study - 1) * 2 + (term === 'even' ? 2 : 1)
 * - Calendar-year sheets (span === 1 matching academicYear, used in fixtures/tests)
 *   cover any year present in their years[] array for the computed active_semester.
 */

export function parseAcademicYearSpan(value) {
  const m = String(value || '').trim().match(/^(\d{4})\s*[-–]\s*(\d{2,4})$/);
  if (!m) return null;
  const start = Number(m[1]);
  let end = Number(m[2]);
  if (m[2].length === 2) {
    const century = Math.floor(start / 100) * 100;
    end = century + end;
    if (end < start) end += 100;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) return null;
  return { start, end, span: end - start };
}

export function isBatchAcademicYear(value) {
  const parsed = parseAcademicYearSpan(value);
  return Boolean(parsed && parsed.span >= 2);
}

export function normalizeTerm(termOrSemester, fallback = 'odd') {
  if (typeof termOrSemester === 'string') {
    const clean = termOrSemester.trim().toLowerCase();
    if (clean === 'odd' || clean === 'even') return clean;
  }
  const num = Number(termOrSemester);
  if (Number.isInteger(num) && num >= 1 && num <= 8) {
    return num % 2 === 0 ? 'even' : 'odd';
  }
  return fallback === 'even' ? 'even' : 'odd';
}

export function activeSemesterFor(yearOfStudy, term) {
  const y = Number(yearOfStudy);
  if (!Number.isInteger(y) || y < 1 || y > 4) return null;
  const resolvedTerm = normalizeTerm(term);
  return (y - 1) * 2 + (resolvedTerm === 'even' ? 2 : 1);
}

/** Calendar academic year label (e.g. "2026-2027"); a new academic year starts in June. */
export function currentCalendarAcademicYear(now = new Date()) {
  const y = now.getFullYear();
  return now.getMonth() >= 5 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
}

/**
 * Infer the term from lists of semester numbers, tried in order. A list decides the
 * term only when all of its semesters share one parity. Returns null when undecided.
 */
export function inferTermFromSemesters(...lists) {
  for (const list of lists) {
    const sems = (list || []).map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 8);
    if (!sems.length) continue;
    if (sems.every(n => n % 2 === 0)) return 'even';
    if (sems.every(n => n % 2 === 1)) return 'odd';
  }
  return null;
}

/**
 * Returns:
 * - integer year_of_study (1..4) when batchAcademicYear is a multi-year cohort (span >= 2)
 *   active during calendar academicYear
 * - 'all' when batchAcademicYear is a single-year calendar label equal to academicYear
 * - null when batchAcademicYear is not active (before intake or already graduated)
 */
export function batchYearOfStudy(batchAcademicYear, calendarAcademicYear) {
  const batchSpan = parseAcademicYearSpan(batchAcademicYear);
  const calSpan = parseAcademicYearSpan(calendarAcademicYear);
  if (batchSpan && calSpan && batchSpan.span >= 2) {
    const year = calSpan.start - batchSpan.start + 1;
    return year >= 1 && year <= 4 ? year : null;
  }
  if (String(batchAcademicYear || '').trim() && String(batchAcademicYear).trim() === String(calendarAcademicYear || '').trim()) {
    return 'all';
  }
  return null;
}

export function extractSheetSemesterCourses(sheet, yearOfStudy, semester) {
  const yearObj = (sheet?.data?.years || []).find(item => Number(item.year) === Number(yearOfStudy));
  if (!yearObj) return { yearObj: null, termObj: null, subjects: [], sections: [] };
  const termObj = (yearObj.semesters || []).find(item => Number(item.semester) === Number(semester)) || null;
  return {
    yearObj,
    termObj,
    subjects: termObj?.subjects || [],
    sections: yearObj.sections || [],
  };
}

/**
 * Resolve all active batch sheets for a department in a given calendar academicYear and term.
 * Does not hard-code batches, departments, years, semesters, or regulations.
 */
export function resolveBatchesForTerm({ sheets = [], academicYear, term = 'odd', sections = [] }) {
  const resolvedTerm = normalizeTerm(term);
  const byYear = new Map();

  for (const sheet of sheets) {
    const mapping = batchYearOfStudy(sheet.academic_year, academicYear);
    if (mapping === null) continue;
    const mappedYears = typeof mapping === 'number'
      ? [mapping]
      : (sheet.data?.years || []).map(y => Number(y.year)).filter(y => y >= 1 && y <= 4);

    for (const y of mappedYears) {
      const sem = activeSemesterFor(y, resolvedTerm);
      const { subjects, sections: sheetSections } = extractSheetSemesterCourses(sheet, y, sem);
      const isBatch = isBatchAcademicYear(sheet.academic_year);
      const matchingDbSections = sections.filter(s => Number(s.year_number) === y && normalizeTerm(s.semester_number) === resolvedTerm);
      const existing = byYear.get(y);
      // Prefer a cohort batch sheet (or one with subjects for this active semester) over empty calendar fallback.
      const candidateScore = (isBatch ? 10 : 0) + (subjects.length > 0 ? 5 : 0);
      const existingScore = existing ? ((existing.isBatchSheet ? 10 : 0) + (existing.courseCount > 0 ? 5 : 0)) : -1;
      if (!existing || candidateScore > existingScore) {
        byYear.set(y, {
          yearOfStudy: y,
          activeSemester: sem,
          term: resolvedTerm,
          batchAcademicYear: sheet.academic_year,
          program: sheet.program,
          sheetId: sheet.id,
          sheetUpdatedAt: sheet.updated_at || null,
          isBatchSheet: isBatch,
          courseCount: subjects.length,
          subjects,
          sheetSections,
          sectionCount: matchingDbSections.length,
          sections: matchingDbSections,
          hasCourses: subjects.length > 0,
        });
      }
    }
  }

  // Also include years that have sections in academic_sections even if no HOD batch sheet exists yet,
  // so callers (wizard & precheck) explicitly surface missing batch sheets instead of silently dropping them.
  for (const sec of sections) {
    const y = Number(sec.year_number);
    if (y < 1 || y > 4 || normalizeTerm(sec.semester_number) !== resolvedTerm) continue;
    if (!byYear.has(y)) {
      const calSpan = parseAcademicYearSpan(academicYear);
      const impliedBatch = calSpan ? `${calSpan.start - (y - 1)}-${calSpan.start - (y - 1) + 4}` : null;
      byYear.set(y, {
        yearOfStudy: y,
        activeSemester: activeSemesterFor(y, resolvedTerm),
        term: resolvedTerm,
        batchAcademicYear: impliedBatch,
        program: null,
        sheetId: null,
        sheetUpdatedAt: null,
        isBatchSheet: true,
        courseCount: 0,
        subjects: [],
        sheetSections: [],
        sectionCount: sections.filter(s => Number(s.year_number) === y && normalizeTerm(s.semester_number) === resolvedTerm).length,
        sections: sections.filter(s => Number(s.year_number) === y && normalizeTerm(s.semester_number) === resolvedTerm),
        hasCourses: false,
        missingSheet: true,
      });
    }
  }

  const batches = [...byYear.values()].sort((a, b) => a.yearOfStudy - b.yearOfStudy);
  const activeSemestersMap = Object.fromEntries(batches.map(b => [b.yearOfStudy, b.activeSemester]));
  return { term: resolvedTerm, batches, activeSemesters: activeSemestersMap };
}
