import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

function baseProps(overrides = {}) {
  return {
    departments: [{ id: 'd1', name: 'CSE', code: 'CSE' }],
    departmentId: 'd1',
    onDepartmentChange: () => {},
    academicYear: '2026-2027',
    onAcademicYearChange: () => {},
    effectiveTerm: 'even',
    onTermChange: () => {},
    contextData: {
      batches: [
        { yearOfStudy: 1, batchAcademicYear: '2026-2030', activeSemester: 2, courseCount: 0, hasCourses: false, sectionCount: 4 },
        { yearOfStudy: 3, batchAcademicYear: '2024-2028', activeSemester: 6, courseCount: 10, hasCourses: true, sectionCount: 4 },
      ],
      sections: [
        { id: 's1a', year_number: 1, section_name: 'A' },
        { id: 's3a', year_number: 3, section_name: 'A' },
        { id: 's3b', year_number: 3, section_name: 'B' },
        { id: 's3c', year_number: 3, section_name: 'C' },
        { id: 's3d', year_number: 3, section_name: 'D' },
      ],
      rooms: [
        { id: 'r1', type: 'classroom', active: true },
        { id: 'r2', type: 'classroom', active: true },
        { id: 'l1', type: 'lab', active: true },
      ],
      roomPoolSettings: { room_count_rule: 'n_minus_2' },
      availableAcademicYears: ['2026-2027'],
    },
    selectedYears: [3],
    scopeSectionIds: ['s3a', 's3b', 's3c', 's3d'],
    onChangeScope: () => {},
    gridDraft: { days: [1, 2, 3, 4, 5, 6], periodsPerDay: 6, lunchAfter: 3, firstPeriodStart: '08:40', periodLength: 50, labBlockPeriods: 3 },
    onGridDraftChange: () => {},
    showGridSettings: false,
    onToggleGridSettings: () => {},
    onSaveTimeGridSettings: () => {},
    roomCountOverride: '',
    onRoomRuleChange: () => {},
    precheck: {
      ok: true,
      blockingCount: 0,
      warningCount: 1,
      roomCount: { ok: true, physicalOk: true, planLabel: 'n - 2', classesCount: 4, plannedRooms: 2, assignedRooms: 4 },
      checks: [
        { code: 'hod_pending_entries', title: 'HOD sheet', ok: true, items: [] },
        { code: 'teacher_load', title: 'Teacher load', ok: false, severity: 'warning', items: [{ ok: false, message: 'Dr. Test has 27 periods, the limit is 26.' }] },
      ],
    },
    precheckBusy: false,
    onRunPrecheck: () => {},
    timeBudget: 20,
    onTimeBudgetChange: () => {},
    startFromPublished: false,
    onStartFromPublishedChange: () => {},
    onStartGeneration: () => {},
    onCancelRun: () => {},
    activeRun: null,
    busy: false,
    error: '',
    onDismissError: () => {},
    notice: '',
    onDismissNotice: () => {},
    warnBanner: '',
    onDismissWarn: () => {},
    onNavigate: () => {},
    onOpenReview: () => {},
    ...overrides,
  };
}

test('PrecheckGenerateStep renders ready state with warning (Generate enabled), disabled empty year, and no SOLVING 0.00s box', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { PrecheckGenerateStep } = await server.ssrLoadModule('/src/PrecheckGenerateStep.jsx');
    const html = renderToStaticMarkup(React.createElement(PrecheckGenerateStep, baseProps()));
    assert.match(html, /Pre-check &amp; Generate/);
    assert.match(html, /6 days · 6 periods · lunch after P3/);
    assert.match(html, /No HOD sheet/);
    assert.match(html, /10 courses/);
    assert.match(html, /4 classes · 2 rooms planned · 4 assigned · plan works/);
    assert.match(html, /1 warning/);
    assert.match(html, /ready, 1 warning/);
    assert.doesNotMatch(html, /Generation Run Status: SOLVING/);
    assert.doesNotMatch(html, /<button[^>]*disabled[^>]*>(?:(?!<\/button>).)*Generate Timetable/);
  } finally {
    await server.close();
  }
});

test('PrecheckGenerateStep follows dynamic grid (5 days, 7 periods, lunch after P4) and disables Generate on blocking error', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { PrecheckGenerateStep } = await server.ssrLoadModule('/src/PrecheckGenerateStep.jsx');
    const html = renderToStaticMarkup(React.createElement(PrecheckGenerateStep, baseProps({
      effectiveTerm: 'odd',
      gridDraft: { days: [1, 2, 3, 4, 5], periodsPerDay: 7, lunchAfter: 4, firstPeriodStart: '08:40', periodLength: 50, labBlockPeriods: 2 },
      precheck: {
        ok: false,
        blockingCount: 1,
        warningCount: 0,
        roomCount: { ok: true, physicalOk: true, classesCount: 4, plannedRooms: 4, assignedRooms: 4 },
        checks: [{ code: 'lab_rooms', title: 'Lab rooms', ok: false, severity: 'error', items: [{ ok: false, message: 'CNS Lab has no assigned room.' }] }],
      },
    })));
    assert.match(html, /5 days · 7 periods · lunch after P4/);
    assert.match(html, /CNS Lab has no assigned room/);
    assert.match(html, /Fix 1 blocking error/);
  } finally {
    await server.close();
  }
});

test('PrecheckGenerateStep shows running phase bar and Cancel (keep best) when run is active, and solver-down card when solver unreachable', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { PrecheckGenerateStep } = await server.ssrLoadModule('/src/PrecheckGenerateStep.jsx');
    const runningHtml = renderToStaticMarkup(React.createElement(PrecheckGenerateStep, baseProps({
      activeRun: { id: 'r1', runNumber: 19, status: 'solving', phase: 'solving', elapsedMs: 12000, budgetSeconds: 20 },
    })));
    assert.match(runningHtml, /✓ Pre-check/);
    assert.match(runningHtml, /Theory classes/);
    assert.match(runningHtml, /0:12 of 0:20 · best so far kept/);
    assert.match(runningHtml, /Cancel \(keep best\)/);

    const downHtml = renderToStaticMarkup(React.createElement(PrecheckGenerateStep, baseProps({
      error: 'The timetable solver service is unavailable at http://127.0.0.1:8000.',
    })));
    assert.match(downHtml, /The timetable solver is not running/);
    assert.match(downHtml, /npm run dev:timetable-solver/);
    assert.match(downHtml, /Check again/);
  } finally {
    await server.close();
  }
});
