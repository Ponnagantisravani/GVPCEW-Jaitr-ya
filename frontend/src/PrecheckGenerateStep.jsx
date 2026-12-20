import React, { useMemo, useState } from 'react';
import { Play, RefreshCw, Settings, Square } from 'lucide-react';
import { FailedRunCard } from './FailedRunCard.jsx';

const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI'];
const DAY_NAMES = { 1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat', 7: 'Sun' };

const PHASES = [
  { id: 'pre_check', label: 'Pre-check' },
  { id: 'labs', label: 'Labs' },
  { id: 'electives', label: 'Electives' },
  { id: 'solving', label: 'Theory classes' },
  { id: 'improving', label: 'Polishing' },
];

function fmtClock(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function buildYearRows(contextData, selectedSectionIds) {
  const sections = contextData.sections || [];
  const batches = contextData.batches || [];
  const byYear = new Map();

  for (const b of batches) {
    const y = Number(b.yearOfStudy);
    if (!Number.isFinite(y)) continue;
    byYear.set(y, {
      year: y,
      label: `Year ${ROMAN[y] || y}`,
      batchLabel: b.batchAcademicYear ? `Batch ${b.batchAcademicYear}` : `Year ${ROMAN[y] || y}`,
      semester: b.activeSemester ?? null,
      courseCount: Number(b.courseCount) || 0,
      hasCourses: Boolean(b.hasCourses || Number(b.courseCount) > 0),
      sections: [],
    });
  }

  for (const sec of sections) {
    const y = Number(sec.year_number);
    if (!Number.isFinite(y)) continue;
    if (!byYear.has(y)) {
      byYear.set(y, {
        year: y,
        label: `Year ${ROMAN[y] || y}`,
        batchLabel: `Year ${ROMAN[y] || y}`,
        semester: sec.semester_number ?? null,
        courseCount: 0,
        hasCourses: true,
        sections: [],
      });
    }
    byYear.get(y).sections.push({
      id: String(sec.id),
      name: String(sec.section_name || sec.name || sec.id),
      selected: selectedSectionIds.includes(String(sec.id)),
    });
  }

  return [...byYear.values()]
    .sort((a, b) => a.year - b.year)
    .map(row => ({
      ...row,
      sections: row.sections.sort((a, b) => a.name.localeCompare(b.name)),
      allSelected: row.sections.length > 0 && row.sections.every(s => s.selected),
      someSelected: row.sections.some(s => s.selected),
    }));
}

export function PrecheckGenerateStep({
  departments,
  departmentId,
  onDepartmentChange,
  academicYear,
  onAcademicYearChange,
  effectiveTerm,
  onTermChange,
  contextData,
  selectedYears,
  scopeSectionIds,
  onChangeScope,
  gridDraft,
  onGridDraftChange,
  showGridSettings,
  onToggleGridSettings,
  onSaveTimeGridSettings,
  roomCountOverride,
  onRoomRuleChange,
  precheck,
  precheckBusy,
  onRunPrecheck,
  timeBudget,
  onTimeBudgetChange,
  startFromPublished,
  onStartFromPublishedChange,
  onStartGeneration,
  onCancelRun,
  activeRun,
  busy,
  error,
  onDismissError,
  notice,
  onDismissNotice,
  warnBanner,
  onDismissWarn,
  onNavigate,
  onOpenReview,
  onRuleMode,
  onCheckRowFix,
  onApplyFix,
  onResetFixes,
  onRunAgain,
  onBestEffort,
  onRoomPlan,
}) {
  const [whyOpen, setWhyOpen] = useState(false);
  const [openWarningKey, setOpenWarningKey] = useState(null);
  const [showFailedCard, setShowFailedCard] = useState(false);

  const isRunning = Boolean(activeRun && ['queued', 'pre_check', 'solving', 'improving'].includes(activeRun.status));
  const isFailed = Boolean(activeRun && ['failed', 'infeasible'].includes(activeRun.status));
  const isDone = Boolean(activeRun && (activeRun.status === 'done' || (activeRun.status === 'cancelled' && activeRun.bestDraftId)));
  const locked = busy || isRunning;

  const yearRows = useMemo(
    () => buildYearRows(contextData, scopeSectionIds),
    [contextData, scopeSectionIds]
  );

  const activeDept = departments.find(d => String(d.id) === String(departmentId));
  const deptShort = activeDept?.code || activeDept?.short_name || activeDept?.name || 'Dept';

  const dayCount = (gridDraft.days || [1, 2, 3, 4, 5, 6]).length;
  const periodsPerDay = Number(gridDraft.periodsPerDay) || 6;
  const lunchAfter = Number(gridDraft.lunchAfter) || 3;
  const gridSummary = `${dayCount} day${dayCount === 1 ? '' : 's'} · ${periodsPerDay} periods · lunch after P${lunchAfter}`;

  const toggleYear = (row) => {
    if (locked || !row.hasCourses) return;
    const rowIds = row.sections.map(s => s.id);
    if (row.someSelected) {
      onChangeScope(scopeSectionIds.filter(id => !rowIds.includes(id)));
    } else {
      onChangeScope([...new Set([...scopeSectionIds, ...rowIds])]);
    }
  };

  const toggleSection = (row, secId) => {
    if (locked || !row.hasCourses) return;
    if (scopeSectionIds.includes(secId)) {
      onChangeScope(scopeSectionIds.filter(id => id !== secId));
    } else {
      onChangeScope([...scopeSectionIds, secId]);
    }
  };

  const selectAllYears = () => {
    if (locked) return;
    const allIds = yearRows.filter(r => r.hasCourses).flatMap(r => r.sections.map(s => s.id));
    onChangeScope(allIds);
  };

  const clearAllYears = () => {
    if (locked) return;
    onChangeScope([]);
  };

  // Derive Ready check rows from precheck payload
  const checks = precheck?.checks || [];
  const checkByCode = useMemo(() => new Map(checks.map(c => [c.code, c])), [checks]);
  const roomCount = precheck?.roomCount || activeRun?.roomCountSummary || null;
  const currentRoomRule = roomCountOverride || contextData.roomPoolSettings?.room_count_rule || 'all_assigned_rooms';

  const blockingErrors = useMemo(() => {
    const out = [];
    for (const chk of checks) {
      if (chk.ok || chk.severity === 'warning') continue;
      if (chk.code === 'room_count_rule') continue;
      const badItems = (chk.items || []).filter(i => i && i.ok === false);
      if (badItems.length) {
        badItems.forEach((it, idx) => {
          out.push({
            id: `${chk.code}:${idx}`,
            code: chk.code,
            title: chk.title,
            message: it.message || `${it.subject || it.section || 'Issue'}`,
            fixStep: chk.fixStep,
            fixLabel: chk.fixLabel || 'Open',
          });
        });
      } else {
        out.push({
          id: chk.code,
          code: chk.code,
          title: chk.title,
          message: chk.message || 'Needs attention before generating.',
          fixStep: chk.fixStep,
          fixLabel: chk.fixLabel || 'Open',
        });
      }
    }
    if (roomCount && roomCount.ok === false && roomCount.physicalOk === false) {
      out.push({
        id: 'room-plan-blocking',
        code: 'room_count_rule',
        title: 'Room plan',
        message: roomCount.message || 'Assigned classrooms have insufficient weekly capacity.',
        fixStep: 'Rooms and Labs',
        fixLabel: 'Open Rooms and Labs',
      });
    }
    return out;
  }, [checks, roomCount]);

  const warningItems = useMemo(() => {
    const out = [];
    for (const chk of checks) {
      if (chk.ok || chk.severity !== 'warning') continue;
      const badItems = (chk.items || []).filter(i => i && i.ok === false);
      if (badItems.length) {
        badItems.forEach((it, idx) => {
          out.push({
            id: `${chk.code}:${idx}`,
            code: chk.code,
            title: chk.title,
            message: it.message || `${it.teacher || it.subject || 'Warning'}`,
            teacherId: it.teacherId || null,
            teacherName: it.teacher || null,
            fixStep: chk.fixStep,
            fixLabel: chk.fixLabel || 'Open',
          });
        });
      } else {
        out.push({
          id: chk.code,
          code: chk.code,
          title: chk.title,
          message: chk.message || 'Warning detected. The run can still start.',
          fixStep: chk.fixStep,
          fixLabel: chk.fixLabel || 'Open',
        });
      }
    }
    return out;
  }, [checks]);

  // Summary strings for the 3 standard Ready check rows
  const selectedCourseCount = yearRows.filter(r => r.someSelected).reduce((sum, r) => sum + r.courseCount, 0);
  const hodCheck = checkByCode.get('hod_pending_entries') || checkByCode.get('section_period_totals');
  const hodOk = !hodCheck || hodCheck.ok !== false;
  const hodSummary = scopeSectionIds.length
    ? `${selectedCourseCount} course${selectedCourseCount === 1 ? '' : 's'}, ${scopeSectionIds.length} section${scopeSectionIds.length === 1 ? '' : 's'}${hodOk ? ', all teachers assigned' : ' — needs HOD review'}`
    : 'Select at least one year above';

  const roomsList = contextData.rooms || [];
  const classroomCount = roomsList.filter(r => ['classroom', 'class_room'].includes(String(r.type || r.room_type || 'classroom').toLowerCase()) && r.active !== false).length;
  const labRoomCount = roomsList.filter(r => !['classroom', 'class_room'].includes(String(r.type || r.room_type || 'classroom').toLowerCase()) && r.active !== false).length;
  const labCheck = checkByCode.get('lab_room_assignment') || checkByCode.get('lab_rooms');
  const roomsOk = !labCheck || labCheck.ok !== false;
  const roomsSummary = `${classroomCount} classroom${classroomCount === 1 ? '' : 's'}, ${labRoomCount} lab room${labRoomCount === 1 ? '' : 's'}${roomsOk ? ', every lab has a room' : ' — lab room needed'}`;

  const ruleSnap = precheck?.ruleSummary || null;
  const rulesCheck = checkByCode.get('teacher_load') || checkByCode.get('block_start_fit');
  const rulesOk = !rulesCheck || rulesCheck.ok !== false || rulesCheck.severity === 'warning';
  const rulesSummary = ruleSnap
    ? `${ruleSnap.strict || 0} Strict, ${ruleSnap.preferred || 0} Preferred, ${ruleSnap.ignored || 0} Ignored`
    : (precheck ? `${checks.filter(c => c.ok).length} of ${checks.length} checks passed` : 'Waiting for pre-check…');

  const roomPlanDot = !roomCount ? 'muted' : roomCount.ok ? 'ok' : (roomCount.physicalOk === false ? 'error' : 'warn');
  const roomPlanSentence = roomCount
    ? `${roomCount.classesCount ?? scopeSectionIds.length} classes · ${roomCount.plannedRooms ?? roomCount.targetRooms ?? 0} rooms planned · ${roomCount.assignedRooms ?? roomCount.activeRooms ?? 0} assigned · ${roomCount.ok ? 'plan works' : (roomCount.message || 'shortfall')}`
    : 'Select sections to check room plan';

  // Solver unreachable special case
  const isSolverError = Boolean(error && /solver.*(unavailable|not running|timed out|503)|ECONNREFUSED|127\.0\.0\.1:8000/i.test(error));

  // Generate button disabled reason (warnings do NOT block Generate; errors DO)
  const hasBlockingError = blockingErrors.length > 0 || (precheck && precheck.blockingCount > 0);
  const generateDisabledReason = !scopeSectionIds.length
    ? 'Select at least one year and section to generate.'
    : precheckBusy
      ? 'Waiting for pre-check to finish.'
      : isSolverError
        ? 'Start the timetable solver service first.'
        : hasBlockingError
          ? `Fix ${blockingErrors.length || precheck?.blockingCount || 1} blocking error(s) before generating.`
          : busy
            ? 'Please wait…'
            : '';
  const canGenerate = !generateDisabledReason && !isRunning;

  const yearSummary = selectedYears.length
    ? selectedYears.map(y => `Year ${ROMAN[y] || y}`).join(', ')
    : 'No year selected';
  const statusSummary = hasBlockingError
    ? `${blockingErrors.length || precheck?.blockingCount} error${(blockingErrors.length || precheck?.blockingCount) === 1 ? '' : 's'}`
    : warningItems.length
      ? `ready, ${warningItems.length} warning${warningItems.length === 1 ? '' : 's'}`
      : precheck
        ? 'ready'
        : 'checking…';

  // Running phase index from real run state
  const currentPhaseIdx = useMemo(() => {
    if (!activeRun) return -1;
    const phase = String(activeRun.phase || activeRun.status || '').toLowerCase();
    const idx = PHASES.findIndex(p => p.id === phase);
    if (idx >= 0) return idx;
    if (phase === 'queued') return 0;
    return 3;
  }, [activeRun]);

  const elapsedSec = Math.round((Number(activeRun?.elapsedMs) || 0) / 1000);
  const budgetSec = Number(activeRun?.budgetSeconds || timeBudget || 20);
  const pct = Math.min(98, Math.max(4, Math.round((elapsedSec / Math.max(1, budgetSec)) * 100)));

  const failedUnplaced = Number(activeRun?.failureDiagnosis?.unplacedCount) || (activeRun?.violations || []).length;

  return (
    <div className="tgen-flat-page">
      <header className="tgen-flat-head tgen-no-print">
        <div className="tgen-eyebrow">ACADEMIC COORDINATOR · AUTOMATIC TIMETABLE GENERATOR WIZARD</div>
        <h1>Pre-check &amp; Generate</h1>
      </header>

      {/* A. Last-run strip */}
      {!isRunning && activeRun && (isFailed || isDone) && (
        <div className={`tgen-lastrun-strip ${isFailed ? 'stopped' : 'done'}`}>
          <span>
            {isFailed
              ? <><strong>Last run (Run {activeRun.runNumber || String(activeRun.id).slice(0, 6)}) stopped:</strong> {failedUnplaced} {failedUnplaced === 1 ? 'class' : 'classes'} had no place.</>
              : <><strong>Last run (Run {activeRun.runNumber || String(activeRun.id).slice(0, 6)}) completed:</strong> timetable is ready to review.</>}
          </span>
          {isFailed ? (
            <button
              type="button"
              className="tgen-small-link"
              onClick={() => setShowFailedCard(v => !v)}
            >
              {showFailedCard ? 'Hide details ▴' : 'View and fix ›'}
            </button>
          ) : (
            <button type="button" className="tgen-small-link" onClick={onOpenReview}>
              Review ›
            </button>
          )}
        </div>
      )}

      {/* Inline Failed-run card right below the Last-run strip when opened */}
      {!isRunning && isFailed && showFailedCard && (
        <div id="tgen-failed-run-anchor">
          <FailedRunCard
            run={activeRun}
            onRuleMode={onRuleMode}
            onCheckRowFix={onCheckRowFix}
            onApplyFix={onApplyFix}
            onResetFixes={onResetFixes}
            onRunAgain={onRunAgain}
            onBestEffort={onBestEffort}
            onNavigate={onNavigate}
            onRoomPlan={onRoomPlan}
            onCheckAgain={() => onRunPrecheck()}
          />
        </div>
      )}

      {/* B. What to generate */}
      <section className="tgen-flat-section" aria-label="What to generate">
        <div className="tgen-section-head">
          <div>
            <h2>What to generate</h2>
            <p>Choose the department, term and the years and sections to include.</p>
          </div>
        </div>

        <div className="tgen-setup-row">
          <label className="tgen-field">
            Department
            <select value={departmentId} disabled={locked} onChange={e => onDepartmentChange(e.target.value)}>
              {departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>
          <label className="tgen-field">
            Academic year
            <input type="text" list="tgen-ay-list" value={academicYear} disabled={locked} onChange={e => onAcademicYearChange(e.target.value)} />
            <datalist id="tgen-ay-list">
              {(contextData.availableAcademicYears || []).map(y => <option key={y} value={y} />)}
            </datalist>
          </label>
          <label className="tgen-field">
            Term
            <select value={effectiveTerm} disabled={locked} onChange={e => onTermChange(e.target.value)}>
              <option value="odd">Odd term (Sem I, III, V, VII)</option>
              <option value="even">Even term (Sem II, IV, VI, VIII)</option>
            </select>
          </label>
          <div className="tgen-field">
            <span>Time grid</span>
            <div className="tgen-grid-summary-bar">
              <span><Settings size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />{gridSummary}</span>
              <button type="button" className="tgen-small-link" disabled={locked} onClick={onToggleGridSettings}>
                {showGridSettings ? 'Close' : 'Edit'}
              </button>
            </div>
          </div>
        </div>

        {showGridSettings && (
          <div className="tgen-grid-editor">
            <div className="tgen-controls">
              <label className="tgen-field">Periods / Day<input type="number" min="2" max="12" disabled={locked} value={gridDraft.periodsPerDay} onChange={e => onGridDraftChange({ ...gridDraft, periodsPerDay: Number(e.target.value) })} /></label>
              <label className="tgen-field">Lunch After Period<input type="number" min="1" max="10" disabled={locked} value={gridDraft.lunchAfter} onChange={e => onGridDraftChange({ ...gridDraft, lunchAfter: Number(e.target.value) })} /></label>
              <label className="tgen-field">First Period Start<input type="text" disabled={locked} value={gridDraft.firstPeriodStart} onChange={e => onGridDraftChange({ ...gridDraft, firstPeriodStart: e.target.value })} /></label>
              <label className="tgen-field">Period Length (min)<input type="number" min="20" max="120" disabled={locked} value={gridDraft.periodLength} onChange={e => onGridDraftChange({ ...gridDraft, periodLength: Number(e.target.value) })} /></label>
              <label className="tgen-field">Lab block (periods)<input type="number" min="2" max="6" disabled={locked} value={gridDraft.labBlockPeriods || 3} onChange={e => onGridDraftChange({ ...gridDraft, labBlockPeriods: Number(e.target.value) })} /></label>
            </div>
            <div className="tgen-pills" style={{ marginTop: 10 }}>
              {[1, 2, 3, 4, 5, 6].map(d => {
                const on = (gridDraft.days || []).includes(d);
                return (
                  <button
                    type="button"
                    key={d}
                    disabled={locked}
                    className={`tgen-pill ${on ? 'selected' : ''}`}
                    onClick={() => onGridDraftChange({
                      ...gridDraft,
                      days: on ? gridDraft.days.filter(x => x !== d) : [...gridDraft.days, d].sort((a, b) => a - b),
                    })}
                  >
                    {DAY_NAMES[d]}
                  </button>
                );
              })}
              <button type="button" className="tgen-btn primary" disabled={locked} onClick={onSaveTimeGridSettings}>
                Save Grid
              </button>
            </div>
          </div>
        )}

        <div className="tgen-year-table-wrap">
          <table className="tgen-year-table">
            <thead>
              <tr>
                <th style={{ width: 32 }} />
                <th>YEAR</th>
                <th>BATCH</th>
                <th>SEMESTER</th>
                <th>HOD SHEET</th>
                <th>
                  <div className="tgen-sec-col-head">
                    <span>SECTIONS</span>
                    <span className="tgen-sec-col-links">
                      <button type="button" className="tgen-small-link" disabled={locked} onClick={selectAllYears}>All years</button>
                      {' · '}
                      <button type="button" className="tgen-small-link" disabled={locked} onClick={clearAllYears}>Clear</button>
                    </span>
                  </div>
                </th>
              </tr>
            </thead>
            <tbody>
              {yearRows.map(row => (
                <tr key={row.year} className={!row.hasCourses ? 'disabled-row' : ''}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Include ${row.label}`}
                      checked={row.someSelected}
                      disabled={locked || !row.hasCourses}
                      onChange={() => toggleYear(row)}
                    />
                  </td>
                  <td><strong>{row.label}</strong></td>
                  <td>{row.batchLabel}</td>
                  <td>{row.semester ? `Sem ${row.semester}` : '—'}</td>
                  <td>
                    <span className={`tgen-hod-pill ${row.hasCourses ? 'ok' : 'empty'}`}>
                      {row.hasCourses ? `${row.courseCount} courses` : 'No HOD sheet'}
                    </span>
                  </td>
                  <td>
                    <div className="tgen-sec-pills">
                      {row.sections.map(sec => (
                        <button
                          key={sec.id}
                          type="button"
                          disabled={locked || !row.hasCourses}
                          aria-pressed={sec.selected}
                          className={`tgen-sec-pill ${sec.selected ? 'selected' : ''}`}
                          onClick={() => toggleSection(row, sec.id)}
                        >
                          {sec.name}
                        </button>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
              {!yearRows.length && (
                <tr>
                  <td colSpan={6} style={{ color: '#64748b', padding: '14px 8px' }}>
                    No batches or sections found for this department and academic year.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Special case: Solver not running */}
      {isSolverError && (
        <section className="tgen-special-card warn" aria-label="Timetable solver not running">
          <div className="tgen-special-copy">
            <strong>The timetable solver is not running</strong>
            <p>Start the solver service locally (<code>npm run dev:timetable-solver</code>) and click Check again.</p>
          </div>
          <div className="tgen-special-actions">
            <button type="button" className="tgen-btn primary" onClick={() => onRunPrecheck()}>
              Check again
            </button>
          </div>
        </section>
      )}

      {error && !isSolverError && (
        <div className="tgen-alert error tgen-no-print">
          <span>{error}</span>
          <button type="button" className="tgen-btn" onClick={onDismissError}>Dismiss</button>
        </div>
      )}
      {warnBanner && (
        <div className="tgen-alert warn tgen-no-print">
          <span>{warnBanner}</span>
          <button type="button" className="tgen-btn" onClick={onDismissWarn}>Dismiss</button>
        </div>
      )}
      {notice && (
        <div className="tgen-alert success tgen-no-print">
          <span>{notice}</span>
          <button type="button" className="tgen-btn" onClick={onDismissNotice}>Dismiss</button>
        </div>
      )}

      {/* C. Ready check */}
      <section className="tgen-flat-section" aria-label="Ready check">
        <div className="tgen-section-head">
          <div>
            <h2>Ready check</h2>
            <p>
              {precheckBusy
                ? 'Checking HOD sheet, rooms & labs, and rules…'
                : 'The pre-check runs automatically when you change the selection.'}
            </p>
          </div>
          <button
            type="button"
            className="tgen-small-link"
            disabled={precheckBusy || locked || !scopeSectionIds.length}
            onClick={() => onRunPrecheck()}
          >
            <RefreshCw size={13} className={precheckBusy ? 'spin' : ''} style={{ verticalAlign: '-2px', marginRight: 4 }} />
            Re-run
          </button>
        </div>

        <div className="tgen-ready-list">
          <div className="tgen-ready-row">
            <div className="tgen-ready-label">
              <span className={`tgen-dot ${!scopeSectionIds.length ? 'muted' : hodOk ? 'ok' : 'error'}`} />
              <strong>HOD sheet</strong>
            </div>
            <div className="tgen-ready-msg">{hodSummary}</div>
            <button type="button" className="tgen-small-link" onClick={() => onNavigate?.('HOD Assignment Sheets')}>
              Open ↗
            </button>
          </div>

          <div className="tgen-ready-row">
            <div className="tgen-ready-label">
              <span className={`tgen-dot ${roomsOk ? 'ok' : 'error'}`} />
              <strong>Rooms and labs</strong>
            </div>
            <div className="tgen-ready-msg">{roomsSummary}</div>
            <button type="button" className="tgen-small-link" onClick={() => onNavigate?.('Rooms and Labs')}>
              Open ↗
            </button>
          </div>

          <div className="tgen-ready-row">
            <div className="tgen-ready-label">
              <span className={`tgen-dot ${rulesOk ? 'ok' : 'error'}`} />
              <strong>Rules and checks</strong>
            </div>
            <div className="tgen-ready-msg">{rulesSummary}</div>
            <button type="button" className="tgen-small-link" onClick={() => onNavigate?.('Rules and checks')}>
              Open ↗
            </button>
          </div>

          <div className="tgen-ready-row tgen-ready-row-room" id="tgen-room-count-check">
            <div className="tgen-ready-label">
              <span className={`tgen-dot ${roomPlanDot}`} />
              <strong>Room plan</strong>
            </div>
            <div className="tgen-ready-msg tgen-ready-room-msg">
              <select
                aria-label="Room plan for this run"
                className="tgen-inline-select"
                value={currentRoomRule}
                disabled={locked || precheckBusy}
                onChange={e => onRoomRuleChange(e.target.value)}
              >
                <option value="all_assigned_rooms">Use all assigned rooms</option>
                <option value="n_minus_1">Enforce n - 1 rooms</option>
                <option value="n_minus_2">Enforce n - 2 rooms</option>
                <option value="n_minus_3">Enforce n - 3 rooms</option>
              </select>
              <span>{roomPlanSentence}</span>
            </div>
            <button type="button" className="tgen-small-link" onClick={() => setWhyOpen(v => !v)}>
              Why? {whyOpen ? '▲' : '▼'}
            </button>
          </div>

          {whyOpen && roomCount && (
            <div className="tgen-ready-expand">
              <span>
                Classes (n): <strong>{roomCount.classesCount}</strong> · Planned rooms: <strong>{roomCount.plannedRooms ?? roomCount.targetRooms}</strong> · Assigned rooms: <strong>{roomCount.assignedRooms ?? roomCount.activeRooms}</strong>
                {roomCount.requiredBlocks != null && <> · Required away blocks: <strong>{roomCount.requiredBlocks}</strong> · Supplied: <strong>{roomCount.suppliedBlocks}</strong> · Shortfall: <strong>{roomCount.blockShortfall ?? 0}</strong></>}
              </span>
              {!roomCount.ok && currentRoomRule !== 'all_assigned_rooms' && (
                <button type="button" className="tgen-btn" disabled={locked} onClick={() => onRoomRuleChange('all_assigned_rooms')}>
                  Use all assigned rooms
                </button>
              )}
            </div>
          )}

          {warningItems.map(warn => {
            const isOpen = openWarningKey === warn.id;
            return (
              <React.Fragment key={warn.id}>
                <div className="tgen-ready-row">
                  <div className="tgen-ready-label">
                    <span className="tgen-dot warn" />
                    <strong>{warningItems.length === 1 ? '1 warning' : warn.title}</strong>
                  </div>
                  <div className="tgen-ready-msg">
                    {warn.message} The run can start but may leave classes unplaced.
                  </div>
                  <button
                    type="button"
                    className="tgen-small-link"
                    onClick={() => setOpenWarningKey(isOpen ? null : warn.id)}
                  >
                    Fix here {isOpen ? '▲' : '▼'}
                  </button>
                </div>
                {isOpen && (
                  <div className="tgen-ready-expand">
                    <span>{warn.message}</span>
                    <button
                      type="button"
                      className="tgen-btn"
                      onClick={() => onNavigate?.(warn.fixStep || 'Rules and checks')}
                    >
                      {warn.fixLabel || 'Open Rules and checks'} ↗
                    </button>
                  </div>
                )}
              </React.Fragment>
            );
          })}

          {blockingErrors.map(err => (
            <div className="tgen-ready-row" key={err.id}>
              <div className="tgen-ready-label">
                <span className="tgen-dot error" />
                <strong>{err.title}</strong>
              </div>
              <div className="tgen-ready-msg">{err.message}</div>
              <button
                type="button"
                className="tgen-small-link"
                onClick={() => onNavigate?.(err.fixStep || 'HOD Assignment Sheets')}
              >
                {err.fixLabel || 'Fix'} ↗
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* D. Bottom bar (Ready vs Running) */}
      {isRunning ? (
        <div className="tgen-bottom-bar running" aria-label="Generation in progress">
          <div className="tgen-phase-chips">
            {PHASES.map((p, idx) => {
              const state = idx < currentPhaseIdx ? 'done' : idx === currentPhaseIdx ? 'current' : 'next';
              return (
                <span key={p.id} className={`tgen-phase-chip ${state}`}>
                  {state === 'done' ? `✓ ${p.label}` : p.label}
                </span>
              );
            })}
          </div>
          <div className="tgen-running-right">
            <div className="tgen-progress-col">
              <div className="tgen-progress-track">
                <div className="tgen-progress-fill" style={{ width: `${pct}%` }} />
              </div>
              <small>
                {fmtClock(elapsedSec)} of {fmtClock(budgetSec)} · best so far kept
              </small>
            </div>
            <button type="button" className="tgen-btn danger" onClick={onCancelRun}>
              <Square size={13} /> Cancel (keep best)
            </button>
          </div>
        </div>
      ) : (
        <div className="tgen-bottom-bar">
          <div className="tgen-bottom-left">
            <label className="tgen-budget-inline">
              <span>Time budget</span>
              <select value={timeBudget} disabled={locked} onChange={e => onTimeBudgetChange(Number(e.target.value))}>
                <option value={20}>20s (Fast)</option>
                <option value={60}>60s (Balanced)</option>
                <option value={300}>300s (Deep)</option>
              </select>
            </label>
            <label className="tgen-stay-close">
              <input
                type="checkbox"
                checked={startFromPublished}
                disabled={locked}
                onChange={e => onStartFromPublishedChange(e.target.checked)}
              />
              <span>Stay close to published timetable</span>
            </label>
          </div>
          <div className="tgen-bottom-right">
            <span className="tgen-bottom-summary">
              {deptShort} · {yearSummary} · {scopeSectionIds.length} section{scopeSectionIds.length === 1 ? '' : 's'} · {statusSummary}
            </span>
            <button
              type="button"
              className="tgen-btn primary"
              disabled={!canGenerate}
              title={generateDisabledReason || 'Generate Timetable'}
              onClick={onStartGeneration}
            >
              <Play size={15} /> Generate Timetable
            </button>
          </div>
        </div>
      )}

      {/* Completed banner */}
      {!isRunning && isDone && (
        <div className="tgen-special-card ok">
          <div className="tgen-special-copy">
            <strong>Timetable generated</strong>
            <p>All selected sections are scheduled. Review the timetable, assign rooms, and publish.</p>
          </div>
          <div className="tgen-special-actions">
            <button type="button" className="tgen-btn primary" onClick={onOpenReview}>
              Review
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
