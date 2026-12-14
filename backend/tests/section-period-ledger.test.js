import test from 'node:test';
import assert from 'node:assert/strict';
import { applySectionPeriodLedger } from '../src/services/sectionPeriodLedger.js';

test('authoritative ledger replaces an old 43-period total and counts each elective block once', () => {
  const classes = ['A', 'B', 'C', 'D'].map(name => ({ id: `section-${name}`, name: `3 ${name}`, days: [1], periodsPerDay: 35 }));
  const tasks = [];
  for (const section of classes) {
    tasks.push(
      { key: `${section.id}:core`, classIds: [section.id], subjectName: 'Core', type: 'theory', periodCount: 15 },
      { key: `${section.id}:soft`, classIds: [section.id], subjectName: 'Soft Skills', type: 'continuous', periodCount: 3 },
      ...['CNS Lab', 'OOSE Lab', 'ML Lab'].map((name, index) => ({ key: `${section.id}:lab-${index}`, classIds: [section.id], subjectName: name, type: 'lab', periodCount: 3 }))
    );
  }
  const electiveBlocks = ['OE2', 'PE2'].map(code => ({
    id: code, name: code, periodsPerWeek: 4,
    sections: classes.map(section => ({ id: section.id })),
    courses: [{ code: `${code}-1` }, { code: `${code}-2` }]
  }));
  for (const section of classes) {
    for (const block of electiveBlocks) {
      for (const option of [1, 2]) {
        for (let period = 1; period <= 4; period++) {
          tasks.push({ key: `${section.id}:${block.id}:${option}:${period}`, classIds: [section.id], subjectCode: `${block.id}-${option}`, subjectName: `Option ${option}`, type: 'elective', electiveBlockId: block.id, periodCount: 1 });
        }
      }
    }
  }
  const oldResponse = { ok: false, blockingCount: 4, blockers: [], checks: [{ code: 'section_period_totals', severity: 'error', ok: false, items: classes.map(section => ({ sectionId: section.id, section: section.name, periods: 43, target: 35, ok: false, message: `${section.name} has 43` })) }] };
  const result = applySectionPeriodLedger(oldResponse, { classes, tasks, electiveBlocks });
  const check = result.checks[0];
  assert.equal(result.ok, true);
  assert.equal(result.blockingCount, 0);
  for (const row of check.items) {
    assert.equal(row.periods, 35);
    assert.equal(row.countedRows.reduce((sum, item) => sum + item.periods, 0), 35);
    assert.deepEqual(row.breakdown, { core: 15, labs: 9, softSkills: 3, electives: 8 });
    assert.match(row.message, /has 35 = core 15 \+ labs 9 \+ soft skills 3 \+ electives 8/);
    assert.equal(row.countedRows.filter(item => item.source === 'elective block').length, 2);
  }
});
