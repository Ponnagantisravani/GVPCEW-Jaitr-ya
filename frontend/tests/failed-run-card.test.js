import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('FailedRunCard renders 3 lab Fix here rows, grouped decisions, accurate counts, and no stale Testing line', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { FailedRunCard } = await server.ssrLoadModule('/src/FailedRunCard.jsx');
    const run = {
      id: 'run-18',
      runNumber: 18,
      status: 'failed',
      elapsedMs: 24221,
      solverFailure: { unplacedCount: 20 },
      appliedFixes: [
        { fixId: 'f1', rowId: 'lab-3', kind: 'add_lab_room', summary: 'Add room LAB5 to ML Lab · this run only · fits Mon P1 – P3' },
      ],
      ruleModes: [{ id: 'rule-one-lab', mode: 'strict' }],
      decisionGroups: [
        {
          id: 'teacher-overload:T9',
          causeKind: 'teacher_overload',
          title: 'Teacher over the limit',
          detail: 'Dr. Test has 27 periods, the limit is 26.',
          teacherId: 'T9',
          teacherName: 'Dr. Test',
          raiseLimitOptions: [27, 28],
          moveCandidates: [{ teacherId: 'T2', teacherName: 'Dr. Beta', periodsUsed: 18, maxPerWeek: 26, taskKey: 'th-1' }],
          affectedCount: 6,
        },
        {
          id: 'rule:rule-one-lab',
          causeKind: 'strict_rule',
          ruleId: 'rule-one-lab',
          title: 'One lab per section per day',
          mode: 'strict',
          canIgnore: true,
          placesIfPreferred: 4,
          placesIfIgnored: 4,
          affectedCount: 7,
          sections: ['III CSE A', 'III CSE B', 'III CSE D'],
        },
        {
          id: 'elective-room-shortage',
          causeKind: 'room_shortage',
          title: 'One classroom for two elective options',
          detail: 'EL-1 options A and B run at the same time.',
          roomCandidates: [{ id: 'R12', name: 'CSC12', seats: 60 }],
          canUseAllAssignedRooms: false,
          affectedCount: 4,
        },
      ],
      failureDiagnosis: {
        unplacedCount: 20,
        diagnosisMs: 11,
        ruleCauses: [],
        dataCauses: [
          { id: 'lab-1', problemKind: 'lab_block', taskKey: 'k1', title: '1 lab block(s) have no available assigned lab room', detail: 'CNS Lab blocked.', affectedCount: 1, action: 'rooms_labs', panelData: { subjectName: 'CNS Lab', periodCount: 3, defaultOption: 'add_lab_room', usableRooms: [], candidateTeachers: { mainCandidates: [], assistantOptions: [] }, startOptions: [], moreStartOptions: { allowedStarts: [], otherStarts: [] } } },
          { id: 'lab-2', problemKind: 'lab_block', taskKey: 'k2', title: '1 lab block(s) have no available assigned lab room', detail: 'OOSE Lab blocked.', affectedCount: 1, action: 'rooms_labs', panelData: { subjectName: 'OOSE Lab', periodCount: 3, defaultOption: 'add_lab_room', usableRooms: [], candidateTeachers: { mainCandidates: [], assistantOptions: [] }, startOptions: [], moreStartOptions: { allowedStarts: [], otherStarts: [] } } },
          { id: 'lab-3', problemKind: 'lab_block', taskKey: 'k3', title: '1 lab block(s) have no available assigned lab room', detail: 'ML Lab blocked.', affectedCount: 1, action: 'rooms_labs', panelData: { subjectName: 'ML Lab', periodCount: 3, defaultOption: 'add_lab_room', usableRooms: [], candidateTeachers: { mainCandidates: [], assistantOptions: [] }, startOptions: [], moreStartOptions: { allowedStarts: [], otherStarts: [] } } },
        ],
      },
    };
    const html = renderToStaticMarkup(React.createElement(FailedRunCard, { run }));
    assert.match(html, /Could not finish: 20 classes have no place/);
    assert.match(html, /0 rules and 4 data problems are the cause/);
    assert.doesNotMatch(html, /Testing Strict rules one at a time/);
    assert.equal((html.match(/Fix here/g) || []).length, 3);
    assert.match(html, /change ready/);
    assert.match(html, /Add room LAB5 to ML Lab/);
    assert.match(html, /17 class blocks need a decision/);
    assert.match(html, /Teacher over the limit/);
    assert.match(html, /Raise limit to 27/);
    assert.match(html, /Move 1 period to/);
    assert.match(html, /One lab per section per day/);
    assert.match(html, /Preferred: places 4 more/);
    assert.match(html, /Add room: CSC12/);
    assert.match(html, /1 change ready/);
    assert.match(html, /Reset all/);
    assert.match(html, /Show 20 unplaced classes/);
    assert.match(html, /Cause diagnosis took 11 ms\. Solver stages took 24\.22s\./);
  } finally {
    await server.close();
  }
});

test('FailedRunCard never shows 0 rules and 0 data problems with unplaced classes, and shows special card when solver is down', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { FailedRunCard } = await server.ssrLoadModule('/src/FailedRunCard.jsx');
    const undiagnosedHtml = renderToStaticMarkup(React.createElement(FailedRunCard, {
      run: {
        id: 'run-20',
        runNumber: 20,
        status: 'failed',
        solverFailure: { unplacedCount: 3 },
        violations: [{ message: 'Solver stopped at time limit.' }],
        failureDiagnosis: { unplacedCount: 3, ruleCauses: [], dataCauses: [] },
      },
    }));
    assert.doesNotMatch(undiagnosedHtml, /0 rules and 0 data problems/);
    assert.match(undiagnosedHtml, /0 rules and 1 data problem/);
    assert.match(undiagnosedHtml, /Not diagnosed/);
    assert.match(undiagnosedHtml, /Solver stopped at time limit/);

    const downHtml = renderToStaticMarkup(React.createElement(FailedRunCard, {
      run: {
        id: 'run-21',
        runNumber: 21,
        status: 'failed',
        violations: [{ message: 'The timetable solver service is unavailable at http://127.0.0.1:8000.' }],
      },
    }));
    assert.match(downHtml, /The timetable solver is not running/);
    assert.match(downHtml, /npm run dev:timetable-solver/);
    assert.match(downHtml, /Check again/);
    assert.doesNotMatch(downHtml, /Could not finish/);
  } finally {
    await server.close();
  }
});
