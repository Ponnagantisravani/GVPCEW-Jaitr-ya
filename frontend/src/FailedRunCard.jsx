import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Copy, ExternalLink } from 'lucide-react';
import { api } from './api.js';
import { RuleModeSeg } from './TimetableRulesWorkspace.jsx';

const errMsg = e => e?.response?.data?.message || e?.message || 'Action failed. Please check inputs and retry.';

const OPTION_TABS = [
  { id: 'add_lab_room', label: 'Add a lab room' },
  { id: 'change_teacher', label: 'Change teacher' },
  { id: 'free_teacher_time', label: 'Free teacher time' },
  { id: 'more_start_periods', label: 'More start periods' },
];

function LabFixPanel({
  row,
  runId,
  onCheckRowFix,
  onApplyFix,
  onCancel,
}) {
  const panel = row.panelData || {};
  const [activeTab, setActiveTab] = useState(panel.defaultOption || 'add_lab_room');
  const [selectedRoomId, setSelectedRoomId] = useState(() => (panel.usableRooms || []).find(r => r.usable)?.id || '');
  const [selectedTeacherId, setSelectedTeacherId] = useState(() => (panel.candidateTeachers?.mainCandidates || []).find(t => t.usable)?.id || '');
  const [selectedAssistantId, setSelectedAssistantId] = useState(() => panel.currentAssistant?.id || (panel.candidateTeachers?.assistantOptions || [])[0]?.id || '');
  const [selectedStart, setSelectedStart] = useState(() => {
    const first = (panel.startOptions || []).find(s => s.canFreeToFit && s.status === 'teacher_busy');
    return first ? `${first.day}:${first.startPeriod}` : '';
  });
  const [extraStarts, setExtraStarts] = useState([]);
  const [thisRunOnly, setThisRunOnly] = useState(true);
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [confirmHardFixed, setConfirmHardFixed] = useState(false);
  const [checking, setChecking] = useState(false);
  const [liveResult, setLiveResult] = useState(null);
  const [applyBusy, setApplyBusy] = useState(false);
  const [panelError, setPanelError] = useState('');

  const currentFix = useMemo(() => {
    const base = {
      taskKey: panel.taskKey || row.taskKey,
      courseCode: panel.subjectCode || '',
      periodCount: panel.periodCount || 3,
    };
    if (activeTab === 'add_lab_room') {
      return selectedRoomId ? { ...base, kind: 'add_lab_room', roomId: selectedRoomId } : null;
    }
    if (activeTab === 'change_teacher') {
      return selectedTeacherId ? { ...base, kind: 'change_teacher', teacherId: selectedTeacherId, assistantId: selectedAssistantId || undefined } : null;
    }
    if (activeTab === 'free_teacher_time') {
      if (!selectedStart) return null;
      const [day, startPeriod] = selectedStart.split(':').map(Number);
      const startObj = (panel.startOptions || []).find(s => s.day === day && s.startPeriod === startPeriod);
      return {
        ...base,
        kind: 'free_teacher_time',
        day,
        startPeriod,
        endPeriod: startObj?.endPeriod || (startPeriod + (panel.periodCount || 3) - 1),
        teacherId: panel.currentMainTeacher?.id || undefined,
      };
    }
    if (activeTab === 'more_start_periods') {
      return extraStarts.length ? { ...base, kind: 'more_start_periods', extraStarts } : null;
    }
    return null;
  }, [activeTab, selectedRoomId, selectedTeacherId, selectedAssistantId, selectedStart, extraStarts, panel, row.taskKey]);

  useEffect(() => {
    let alive = true;
    setConfirmHardFixed(false);
    setPanelError('');
    if (!currentFix) {
      setLiveResult(
        activeTab === 'more_start_periods'
          ? {
              fits: false,
              message: 'Not enough yet',
              explanation: `Pick one or more other starts inside one half of the day. If none frees a ${panel.periodCount || 3}-period slot, try Free teacher time or Change teacher.`,
            }
          : null
      );
      return () => { alive = false; };
    }
    setChecking(true);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (alive) {
        setChecking(false);
        setLiveResult({ fits: false, timedOut: true, message: 'Could not verify in time', explanation: 'The 3-second check reached its time limit. Do not assume this fits; try another option or run again.' });
      }
    }, 3000);
    Promise.resolve(onCheckRowFix(currentFix))
      .then(res => {
        if (!alive || timedOut) return;
        clearTimeout(timer);
        if (res?.timedOut) {
          setLiveResult({ fits: false, timedOut: true, message: 'Could not verify in time', explanation: res.explanation || 'The short trial reached its time limit.' });
        } else {
          setLiveResult(res);
        }
      })
      .catch(err => {
        if (!alive || timedOut) return;
        clearTimeout(timer);
        const msg = errMsg(err);
        const isTimeout = /timeout|abort/i.test(msg);
        setLiveResult({
          fits: false,
          timedOut: isTimeout,
          message: isTimeout ? 'Could not verify in time' : 'Check failed',
          explanation: isTimeout ? 'The 3-second check reached its time limit.' : msg,
        });
      })
      .finally(() => {
        clearTimeout(timer);
        if (alive && !timedOut) setChecking(false);
      });
    return () => { alive = false; clearTimeout(timer); };
  }, [currentFix, activeTab, onCheckRowFix, panel.periodCount]);

  const toggleExtraStart = (chip) => {
    if (chip.crossesLunch) return;
    setExtraStarts(prev => {
      const exists = prev.some(s => s.day === chip.day && s.startPeriod === chip.startPeriod);
      return exists
        ? prev.filter(s => !(s.day === chip.day && s.startPeriod === chip.startPeriod))
        : [...prev, { day: chip.day, startPeriod: chip.startPeriod }];
    });
  };

  const buildSummary = () => {
    const subj = panel.subjectName || row.title || 'Lab';
    const scopeText = saveAsDefault ? 'saved as default' : 'this run only';
    const fitText = liveResult?.fitSlot?.label ? ` · fits ${liveResult.fitSlot.label}` : '';
    if (activeTab === 'add_lab_room') {
      const rm = (panel.usableRooms || []).find(r => r.id === selectedRoomId);
      return `Add room ${rm?.name || selectedRoomId} to ${subj} · ${scopeText}${fitText}`;
    }
    if (activeTab === 'change_teacher') {
      const t = (panel.candidateTeachers?.mainCandidates || []).find(c => c.id === selectedTeacherId);
      return `Change ${subj} teacher to ${t?.name || selectedTeacherId} · ${scopeText}${fitText}`;
    }
    if (activeTab === 'free_teacher_time') {
      const [d, s] = selectedStart.split(':').map(Number);
      const st = (panel.startOptions || []).find(o => o.day === d && o.startPeriod === s);
      return `Free ${panel.currentMainTeacher?.name || 'teacher'} on ${st?.label || selectedStart} · ${scopeText}${fitText}`;
    }
    return `Allow ${extraStarts.length} extra start(s) for ${subj} · ${scopeText}${fitText}`;
  };

  const canApply = Boolean(
    currentFix
    && liveResult?.fits
    && !checking
    && !applyBusy
    && (!liveResult?.warning || confirmHardFixed)
  );

  const handleApply = async () => {
    if (!canApply) return;
    setApplyBusy(true);
    setPanelError('');
    try {
      await onApplyFix({
        rowId: row.id,
        fix: currentFix,
        saveAsDefault,
        summary: buildSummary(),
        fitSlot: liveResult?.fitSlot || null,
      });
      onCancel();
    } catch (err) {
      setPanelError(errMsg(err));
    } finally {
      setApplyBusy(false);
    }
  };

  const startOptions = panel.startOptions || [];
  const usableRooms = panel.usableRooms || [];
  const mainCandidates = panel.candidateTeachers?.mainCandidates || [];
  const assistantOptions = panel.candidateTeachers?.assistantOptions || [];
  const allowedChips = panel.moreStartOptions?.allowedStarts || [];
  const otherChips = panel.moreStartOptions?.otherStarts || [];
  const periodCount = panel.periodCount || 3;

  return (
    <div className="tgen-fix-panel" data-testid={`fix-panel-${row.id}`} data-run-id={runId}>
      <div className="tgen-fix-tabs" role="tablist" aria-label={`Fix options for ${panel.subjectName || row.title}`}>
        {OPTION_TABS.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`tgen-fix-tab ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="tgen-fix-body">
        <div className="tgen-fix-left">
          {activeTab === 'add_lab_room' && (
            <div>
              <p className="tgen-fix-hint">
                Free lab rooms you can add to {panel.subjectName || 'this lab'}. <strong>Pick one.</strong> Rooms already used in the needed periods are greyed with the reason.
              </p>
              <div className="tgen-fix-radio-list">
                {usableRooms.map(room => {
                  const selected = selectedRoomId === room.id;
                  const meta = [room.reason, room.seats ? `${room.seats} seats` : null, room.type].filter(Boolean).join(' · ');
                  return (
                    <label
                      key={room.id}
                      className={`tgen-fix-radio-item ${selected ? 'selected' : ''} ${!room.usable ? 'disabled' : ''}`}
                    >
                      <input
                        type="radio"
                        name={`lab-room-${row.id}`}
                        checked={selected}
                        disabled={!room.usable}
                        onChange={() => setSelectedRoomId(room.id)}
                      />
                      <div className="tgen-fix-radio-copy">
                        <strong>{room.name}</strong>
                        <small>{meta}</small>
                      </div>
                      <span className={`tgen-fix-badge ${room.usable ? 'fits' : 'muted'}`}>
                        {room.usable && room.fitsStart ? `Fits ${room.fitsStart.label} ✓` : room.alreadyAssigned ? 'Already added' : 'Does not fit'}
                      </span>
                    </label>
                  );
                })}
                {!usableRooms.length && <p className="tgen-fix-hint">No lab rooms are configured in the room pool yet.</p>}
              </div>
            </div>
          )}

          {activeTab === 'change_teacher' && (
            <div>
              <p className="tgen-fix-hint">
                Pick another teacher for {panel.subjectName || 'this lab'}.
                {panel.currentMainTeacher && (
                  <> <strong>Current: {panel.currentMainTeacher.name} ({panel.currentMainTeacher.freeStarts} free starts).</strong></>
                )}
              </p>
              <div className="tgen-fix-radio-list">
                {mainCandidates.map(teacher => {
                  const selected = selectedTeacherId === teacher.id;
                  return (
                    <label
                      key={teacher.id}
                      className={`tgen-fix-radio-item ${selected ? 'selected' : ''} ${!teacher.usable ? 'disabled' : ''}`}
                    >
                      <input
                        type="radio"
                        name={`lab-teacher-${row.id}`}
                        checked={selected}
                        disabled={!teacher.usable}
                        onChange={() => setSelectedTeacherId(teacher.id)}
                      />
                      <div className="tgen-fix-radio-copy">
                        <strong>{teacher.name}</strong>
                        <small>{teacher.reason}</small>
                      </div>
                      <span className={`tgen-fix-badge ${teacher.usable ? 'fits' : teacher.overLimit ? 'warn' : 'muted'}`}>
                        {teacher.usable && teacher.fitsStart ? `Fits ${teacher.fitsStart.label} ✓` : teacher.overLimit ? 'Over the limit' : 'No common start'}
                      </span>
                    </label>
                  );
                })}
              </div>
              {assistantOptions.length > 0 && (
                <div className="tgen-fix-assistant">
                  <label>
                    <span>Assistant (keep or change)</span>
                    <select value={selectedAssistantId} onChange={e => setSelectedAssistantId(e.target.value)}>
                      {assistantOptions.map(a => (
                        <option key={a.id} value={a.id}>
                          {a.isCurrent ? `Keep: ${a.name}` : a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </div>
          )}

          {activeTab === 'free_teacher_time' && (
            <div>
              <p className="tgen-fix-hint">
                These are the {startOptions.length} possible {periodCount}-period starts. <strong>Tap one to free the teacher for it in this run.</strong>
              </p>
              <div className="tgen-fix-starts-grid">
                {startOptions.map(slot => {
                  const key = `${slot.day}:${slot.startPeriod}`;
                  const isSelected = selectedStart === key;
                  const isAmber = slot.status === 'rooms_in_use';
                  const disabled = isAmber || slot.status === 'section_busy';
                  return (
                    <button
                      key={key}
                      type="button"
                      disabled={disabled}
                      className={`tgen-fix-start-box ${isSelected ? 'selected' : ''} ${isAmber ? 'amber' : ''}`}
                      onClick={() => setSelectedStart(key)}
                    >
                      <strong>{slot.label}</strong>
                      <small>
                        {isSelected
                          ? (liveResult?.fits ? 'Freed by you · fits ✓' : 'Selected')
                          : slot.reason}
                      </small>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {activeTab === 'more_start_periods' && (
            <div>
              <p className="tgen-fix-hint">
                {panel.subjectName || 'This lab'} is allowed on these starts. <strong>Tick more to allow.</strong>
              </p>
              <div className="tgen-fix-chips">
                {allowedChips.map(chip => (
                  <span key={`${chip.day}:${chip.startPeriod}`} className="tgen-fix-chip allowed">
                    ✓ {chip.shortLabel}
                  </span>
                ))}
              </div>
              <p className="tgen-fix-subhead">Other starts</p>
              <div className="tgen-fix-chips">
                {otherChips.map(chip => {
                  const picked = extraStarts.some(s => s.day === chip.day && s.startPeriod === chip.startPeriod);
                  return (
                    <button
                      key={`${chip.day}:${chip.startPeriod}`}
                      type="button"
                      disabled={chip.crossesLunch}
                      className={`tgen-fix-chip ${chip.crossesLunch ? 'crossed' : ''} ${picked ? 'picked' : ''}`}
                      onClick={() => toggleExtraStart(chip)}
                    >
                      {chip.crossesLunch
                        ? `${chip.shortLabel} · crosses lunch`
                        : `${picked ? '✓' : '+'} ${chip.shortLabel} · ${chip.reason}`}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="tgen-fix-preview" aria-live="polite">
          <h4>After this change</h4>
          {checking && <p className="tgen-fix-status muted">Checking…</p>}
          {!checking && liveResult && (
            <>
              <p className={`tgen-fix-status ${liveResult.fits ? 'fits' : 'warn'}`}>
                {liveResult.fits ? `✓ ${liveResult.message}` : liveResult.message}
              </p>
              <p className="tgen-fix-expl">{liveResult.explanation}</p>
              {liveResult.warning && (
                <label className="tgen-fix-warning">
                  <input
                    type="checkbox"
                    checked={confirmHardFixed}
                    onChange={e => setConfirmHardFixed(e.target.checked)}
                  />
                  <span>{liveResult.warning}</span>
                </label>
              )}
            </>
          )}
          {!checking && !liveResult && (
            <p className="tgen-fix-expl">Pick an option on the left to check if it fits.</p>
          )}

          <div className="tgen-fix-scope-ticks">
            <label>
              <input
                type="checkbox"
                checked={thisRunOnly}
                onChange={e => {
                  setThisRunOnly(e.target.checked);
                  if (e.target.checked) setSaveAsDefault(false);
                }}
              />
              <span>This run only</span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={saveAsDefault}
                onChange={e => {
                  setSaveAsDefault(e.target.checked);
                  if (e.target.checked) setThisRunOnly(false);
                }}
              />
              <span>
                {activeTab === 'add_lab_room'
                  ? 'Save as default (updates Rooms and Labs)'
                  : 'Save as default'}
              </span>
            </label>
          </div>

          {panelError && <p className="tgen-fix-error" role="alert">{panelError}</p>}

          <div className="tgen-fix-actions">
            <button
              type="button"
              className="tgen-btn primary"
              disabled={!canApply}
              onClick={handleApply}
            >
              {applyBusy ? 'Applying…' : 'Apply change'}
            </button>
            <button type="button" className="tgen-btn" onClick={onCancel}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function FailedRunCard({
  run,
  onRuleMode = async () => {},
  onCheckRowFix = async () => ({ fits: false, message: 'Unavailable', explanation: '' }),
  onApplyFix = async () => {},
  onResetFixes = async () => {},
  onRunAgain = () => {},
  onBestEffort = () => {},
  onNavigate = () => {},
  onRoomPlan = () => {},
  onCheckAgain = null,
}) {
  const diagnosis = run.failureDiagnosis || {};
  const fixBtnRefs = useRef({});
  const [showUnplaced, setShowUnplaced] = useState(false);
  const [saveDefault, setSaveDefault] = useState(false);
  const [selectedModes, setSelectedModes] = useState({});
  const [openRowId, setOpenRowId] = useState(null);
  const [copyNotice, setCopyNotice] = useState('');
  const [relaxation, setRelaxation] = useState(diagnosis.relaxation || null);
  const [diagnosisBusy, setDiagnosisBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState('');

  const closePanelAndRestoreFocus = (rowId) => {
    setOpenRowId(null);
    if (rowId && fixBtnRefs.current[rowId]) {
      setTimeout(() => fixBtnRefs.current[rowId]?.focus(), 0);
    }
  };

  // Special case 1: Solver service is not reachable — do not show as a failed run
  const firstViolationMsg = String(run.violations?.[0]?.message || run.explanation || '');
  const isSolverDown = /solver.*(unavailable|not running|timed out|503)|ECONNREFUSED|127\.0\.0\.1:8000/i.test(firstViolationMsg);
  if (isSolverDown) {
    return (
      <section className="tgen-special-card warn" aria-label="Timetable solver not running">
        <div className="tgen-special-copy">
          <strong>The timetable solver is not running</strong>
          <p>Start the local solver service and check again: <code>npm run dev:timetable-solver</code></p>
        </div>
        <div className="tgen-special-actions">
          <button type="button" className="tgen-btn primary" onClick={() => (onCheckAgain ? onCheckAgain() : onRunAgain())}>
            Check again
          </button>
        </div>
      </section>
    );
  }

  useEffect(() => {
    let alive = true;
    if (run.solverFailure) {
      const rows = (run.conflictingRules || []).map(rule => ({
        ...rule,
        kind: 'rule',
        title: rule.label || rule.title,
        classesFreed: Number(rule.placesIfPreferred) || 0,
        ignoredFreed: Number(rule.placesIfIgnored) || 0,
        detail: rule.message,
        suggested: Boolean(rule.suggested),
      }));
      setRelaxation({
        tested: Number(run.diagnosis?.testedStrictRules) || 0,
        productive: rows.length,
        timedOut: Number(run.diagnosis?.timedOut) || 0,
        ruleCauses: rows,
        diagnosisMs: Number(run.diagnosis?.diagnosisTimeMs) || 0,
      });
      setDiagnosisBusy(false);
      return () => { alive = false; };
    }
    setDiagnosisBusy(true);
    api.post(`/timetable/runs/${run.id}/diagnose-relaxations`)
      .then(({ data }) => { if (alive) setRelaxation(data); })
      .catch(() => {})
      .finally(() => { if (alive) setDiagnosisBusy(false); });
    return () => { alive = false; };
  }, [run.id, run.solverFailure]);

  const appliedFixes = run.appliedFixes || [];
  const appliedByRow = useMemo(
    () => new Map(appliedFixes.map(item => [String(item.rowId), item])),
    [appliedFixes]
  );

  const rules = relaxation?.ruleCauses?.length ? relaxation.ruleCauses : (diagnosis.ruleCauses || []);
  const allData = diagnosis.dataCauses || [];
  const labRows = allData.filter(item => item.problemKind === 'lab_block' || item.panelData);
  const otherDataRows = allData.filter(item => !(item.problemKind === 'lab_block' || item.panelData));
  const decisionGroups = (run.decisionGroups?.length ? run.decisionGroups : diagnosis.decisionGroups) || [];

  const nonLabUnplacedCount = useMemo(() => {
    const total = Number(diagnosis.unplacedCount) || (run.violations || []).length;
    const labCount = labRows.reduce((sum, item) => sum + Math.max(1, Number(item.affectedCount) || 1), 0);
    return Math.max(0, total - labCount);
  }, [diagnosis.unplacedCount, run.violations, labRows]);

  const hasDecisionBlock = decisionGroups.length > 0;
  const displayedRuleCount = rules.filter(r => !decisionGroups.some(g => g.causeKind === 'strict_rule' && String(g.ruleId) === String(r.id || r.ruleId))).length;
  const rawDataCount = labRows.length + (hasDecisionBlock ? 1 : otherDataRows.length);
  const n = Number(diagnosis.unplacedCount) || (run.violations || []).length;
  const needsNotDiagnosedFallback = n > 0 && displayedRuleCount === 0 && rawDataCount === 0;
  const displayedDataCount = rawDataCount + (needsNotDiagnosedFallback ? 1 : 0);
  const readyCount = appliedFixes.length + (run.runOverrides || []).length;

  const subjects = diagnosis.unplacedBySubject?.length
    ? diagnosis.unplacedBySubject
    : (run.notPlacedGrouped || diagnosis.notPlacedGrouped || []).map(group => ({
        subject: group.label || group.causeId,
        code: '',
        count: Number(group.count) || group.classes?.length || 0,
        sections: [...new Set((group.classes || []).flatMap(item => item.sections || []))],
      }));

  const technical = [
    `Run ${run.id}: ${run.status}`,
    `Unplaced classes: ${n}`,
    `Solver stages: ${(run.solverStages || []).map(stage => `${stage.stage} ${stage.elapsedMs}ms`).join(' -> ')}`,
    `Rule causes: ${rules.map(item => item.title || item.label || item.rule_code).join('; ') || 'None confirmed'}`,
    `Data causes: ${allData.map(item => `${item.title}: ${item.detail}`).join('; ') || 'None'}`,
    `Decision groups: ${decisionGroups.map(g => `${g.title}: ${g.detail}`).join('; ') || 'None'}`,
    `Unplaced by subject: ${subjects.map(item => `${item.subject}${item.code ? ` (${item.code})` : ''}: ${item.count} in ${(item.sections || []).join(', ')}`).join('; ')}`,
  ].join('\n');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(technical);
      setCopyNotice('Copied');
      setTimeout(() => setCopyNotice(''), 1800);
    } catch {
      setCopyNotice('Clipboard unavailable');
    }
  };

  const modeChanged = async (ruleId, mode) => {
    const id = String(ruleId || '');
    if (!id) return;
    setActionBusy(true);
    setActionError('');
    try {
      await onRuleMode(id, mode, saveDefault);
      setSelectedModes(current => ({ ...current, [id]: mode }));
    } catch (error) {
      setActionError(errMsg(error));
    } finally {
      setActionBusy(false);
    }
  };

  const applyQuickGroupFix = async (rowId, fix, summary) => {
    setActionBusy(true);
    setActionError('');
    try {
      await onApplyFix({ rowId, fix, saveAsDefault: saveDefault, summary, fitSlot: null });
    } catch (error) {
      setActionError(errMsg(error));
    } finally {
      setActionBusy(false);
    }
  };

  const resetFix = async (rowId = null) => {
    setActionBusy(true);
    setActionError('');
    try {
      await onResetFixes(rowId);
    } catch (error) {
      setActionError(errMsg(error));
    } finally {
      setActionBusy(false);
    }
  };

  const runAgain = async () => {
    setActionBusy(true);
    setActionError('');
    try {
      await onRunAgain();
    } catch (error) {
      setActionError(errMsg(error));
    } finally {
      setActionBusy(false);
    }
  };

  const bestEffort = async () => {
    setActionBusy(true);
    setActionError('');
    try {
      await onBestEffort();
    } catch (error) {
      setActionError(errMsg(error));
    } finally {
      setActionBusy(false);
    }
  };

  const standaloneRules = rules.filter(
    r => !decisionGroups.some(g => g.causeKind === 'strict_rule' && String(g.ruleId) === String(r.id || r.ruleId))
  );

  return (
    <section className="tgen-failed-card" aria-label="Failed timetable run">
      <header className="tgen-failed-head">
        <div>
          <h2>Could not finish: {n} {n === 1 ? 'class has' : 'classes have'} no place</h2>
          <p>
            {displayedRuleCount} {displayedRuleCount === 1 ? 'rule' : 'rules'} and {displayedDataCount} {displayedDataCount === 1 ? 'data problem' : 'data problems'} are the cause. Fix them here, then run again.
          </p>
        </div>
        <span className="tgen-failed-chip">
          Run {run.runNumber || String(run.id).slice(0, 6)} · stopped
        </span>
      </header>

      <div className="tgen-failed-causes">
        {diagnosisBusy && (
          <p className="tgen-failed-diagnosis-time">Testing Strict rules one at a time…</p>
        )}

        {standaloneRules.map((rule, index) => {
          const id = String(rule.id || rule.ruleId || index);
          const mode = selectedModes[id] || run.ruleModes?.find(item => item.id === id)?.mode || rule.mode || 'strict';
          const costLabel = `Preferred: places ${Number(rule.placesIfPreferred ?? rule.classesFreed) || 0} more`;
          return (
            <article className="tgen-failed-row" key={id}>
              <div className="tgen-failed-copy">
                <button
                  type="button"
                  className="tgen-failed-rule-link"
                  onClick={() => onNavigate?.('Rules and checks')}
                >
                  {rule.title || rule.label || rule.rule_code || 'Timetable rule'} <ExternalLink size={13} />
                </button>
                {rule.suggested && <span className="tgen-failed-suggested">Suggested</span>}
                <small>
                  {rule.detail}
                  {rule.sections?.length ? ` Blocks classes in ${rule.sections.join(', ')}.` : ''}
                </small>
              </div>
              <div className="tgen-failed-rule-control">
                <small className="tgen-failed-cost">{costLabel}</small>
                <RuleModeSeg
                  value={mode}
                  canIgnore={rule.can_ignore !== false}
                  disabled={actionBusy}
                  ariaLabel={`Mode for ${rule.title || rule.rule_code}`}
                  onChange={value => modeChanged(id, value)}
                />
              </div>
            </article>
          );
        })}

        {labRows.map(item => {
          const isOpen = openRowId === item.id;
          const applied = appliedByRow.get(String(item.id));
          const navTarget = item.action === 'hod_sheet' ? 'HOD Assignment Sheets' : 'Rooms and Labs';
          const navLabel = item.action === 'hod_sheet' ? 'Open HOD sheet' : 'Open Rooms and Labs';
          return (
            <article className="tgen-failed-row tgen-failed-row-expandable" key={item.id}>
              <div className="tgen-failed-row-top">
                <div className="tgen-failed-copy">
                  <div className="tgen-failed-title-line">
                    <strong>{item.title || '1 lab block(s) have no available assigned lab room'}</strong>
                    {applied && <span className="tgen-change-ready-pill">change ready</span>}
                  </div>
                  <small>
                    {item.detail}
                    {item.affectedCount ? ` Blocks ${item.affectedCount} ${item.affectedCount === 1 ? 'class' : 'classes'}.` : ''}
                  </small>
                  {applied && (
                    <div className="tgen-applied-summary">
                      <span>✓ {applied.summary}</span>
                      <button type="button" className="tgen-reset-link" onClick={() => resetFix(item.id)}>
                        Reset
                      </button>
                    </div>
                  )}
                </div>
                <div className="tgen-failed-action-stack">
                  <button
                    ref={el => { fixBtnRefs.current[item.id] = el; }}
                    type="button"
                    className={`tgen-btn ${isOpen ? 'primary' : ''}`}
                    aria-expanded={isOpen}
                    onClick={() => (isOpen ? closePanelAndRestoreFocus(item.id) : setOpenRowId(item.id))}
                  >
                    Fix here {isOpen ? '▲' : '▼'}
                  </button>
                  <button
                    type="button"
                    className="tgen-small-link"
                    onClick={() => onNavigate?.(navTarget)}
                  >
                    {navLabel} ↗
                  </button>
                </div>
              </div>

              {isOpen && item.panelData && (
                <LabFixPanel
                  row={item}
                  runId={run.id}
                  onCheckRowFix={onCheckRowFix}
                  onApplyFix={onApplyFix}
                  onCancel={() => closePanelAndRestoreFocus(item.id)}
                />
              )}
            </article>
          );
        })}

        {hasDecisionBlock && (
          <div className="tgen-decision-block">
            <div className="tgen-decision-header">
              <div>
                <strong>{nonLabUnplacedCount || decisionGroups.reduce((s, g) => s + (Number(g.affectedCount) || 0), 0)} class blocks need a decision</strong>
                <small>Grouped by cause. Change each group here.</small>
              </div>
              <button type="button" className="tgen-small-link" onClick={() => onNavigate?.('HOD Assignment Sheets')}>
                Open HOD sheet ↗
              </button>
            </div>

            {decisionGroups.map(group => {
              const applied = appliedByRow.get(String(group.id));
              if (group.causeKind === 'strict_rule') {
                const rid = String(group.ruleId || group.id);
                const mode = selectedModes[rid] || run.ruleModes?.find(r => r.id === rid)?.mode || group.mode || 'strict';
                return (
                  <article className="tgen-failed-row tgen-decision-row" key={group.id}>
                    <div className="tgen-failed-copy">
                      <strong>{group.title}</strong>
                      <small>
                        Blocks {group.affectedCount} {group.affectedCount === 1 ? 'class' : 'classes'}
                        {group.sections?.length ? ` in ${group.sections.join(', ')}` : ''}.
                      </small>
                    </div>
                    <div className="tgen-failed-rule-control">
                      <small className="tgen-failed-cost">
                        Preferred: places {Number(group.placesIfPreferred) || 0} more
                      </small>
                      <RuleModeSeg
                        value={mode}
                        canIgnore={group.canIgnore !== false}
                        disabled={actionBusy}
                        ariaLabel={`Mode for ${group.title}`}
                        onChange={value => modeChanged(rid, value)}
                      />
                    </div>
                  </article>
                );
              }

              if (group.causeKind === 'teacher_overload' || group.causeKind === 'teacher_slot_conflict') {
                return (
                  <article className="tgen-failed-row tgen-decision-row" key={group.id}>
                    <div className="tgen-failed-copy">
                      <div className="tgen-failed-title-line">
                        <strong>{group.title}</strong>
                        {applied && <span className="tgen-change-ready-pill">change ready</span>}
                      </div>
                      <small>
                        {group.detail} Blocks {group.affectedCount} {group.affectedCount === 1 ? 'class' : 'classes'}.
                      </small>
                      {applied && (
                        <div className="tgen-applied-summary">
                          <span>✓ {applied.summary}</span>
                          <button type="button" className="tgen-reset-link" onClick={() => resetFix(group.id)}>Reset</button>
                        </div>
                      )}
                    </div>
                    <div className="tgen-decision-controls">
                      {group.teacherId && (group.raiseLimitOptions || []).length > 0 && (
                        <select
                          aria-label={`Raise limit for ${group.teacherName}`}
                          className="tgen-inline-select"
                          defaultValue=""
                          disabled={actionBusy}
                          onChange={e => {
                            if (!e.target.value) return;
                            const val = Number(e.target.value);
                            applyQuickGroupFix(
                              group.id,
                              { kind: 'raise_teacher_limit', teacherId: group.teacherId, newLimit: val },
                              `Raise ${group.teacherName}'s limit to ${val} · ${saveDefault ? 'saved as default' : 'this run only'}`
                            );
                          }}
                        >
                          <option value="">Raise limit to {group.raiseLimitOptions[0]}</option>
                          {group.raiseLimitOptions.map(lim => (
                            <option key={lim} value={lim}>Raise limit to {lim}</option>
                          ))}
                        </select>
                      )}
                      {(group.moveCandidates || []).length > 0 && (
                        <select
                          aria-label={`Move 1 period from ${group.teacherName}`}
                          className="tgen-inline-select"
                          defaultValue=""
                          disabled={actionBusy}
                          onChange={e => {
                            if (!e.target.value) return;
                            const cand = group.moveCandidates.find(c => String(c.teacherId) === e.target.value);
                            applyQuickGroupFix(
                              group.id,
                              { kind: 'move_teacher_period', teacherId: group.teacherId, toTeacherId: e.target.value, taskKey: cand?.taskKey || '' },
                              `Move 1 period to ${cand?.teacherName || e.target.value} · ${saveDefault ? 'saved as default' : 'this run only'}`
                            );
                          }}
                        >
                          <option value="">Move 1 period to…</option>
                          {group.moveCandidates.map(c => (
                            <option key={c.teacherId} value={c.teacherId}>
                              {c.teacherName} ({c.periodsUsed}/{c.maxPerWeek})
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  </article>
                );
              }

              if (group.causeKind === 'room_shortage') {
                return (
                  <article className="tgen-failed-row tgen-decision-row" key={group.id}>
                    <div className="tgen-failed-copy">
                      <div className="tgen-failed-title-line">
                        <strong>{group.title}</strong>
                        {applied && <span className="tgen-change-ready-pill">change ready</span>}
                      </div>
                      <small>
                        {group.detail} Blocks {group.affectedCount} {group.affectedCount === 1 ? 'class' : 'classes'}.
                      </small>
                      {applied && (
                        <div className="tgen-applied-summary">
                          <span>✓ {applied.summary}</span>
                          <button type="button" className="tgen-reset-link" onClick={() => resetFix(group.id)}>Reset</button>
                        </div>
                      )}
                    </div>
                    <div className="tgen-decision-controls">
                      <select
                        aria-label={`Add room for ${group.title}`}
                        className="tgen-inline-select"
                        defaultValue=""
                        disabled={actionBusy}
                        onChange={e => {
                          if (!e.target.value) return;
                          if (e.target.value === 'all_assigned_rooms') {
                            applyQuickGroupFix(
                              group.id,
                              { kind: 'add_classroom', useAllAssignedRooms: true, roomId: 'all_assigned_rooms' },
                              `Use all assigned rooms · ${saveDefault ? 'saved as default' : 'this run only'}`
                            );
                          } else {
                            const rm = (group.roomCandidates || []).find(r => String(r.id) === e.target.value);
                            applyQuickGroupFix(
                              group.id,
                              { kind: 'add_classroom', roomId: e.target.value, roomName: rm?.name || e.target.value },
                              `Add room ${rm?.name || e.target.value} · ${saveDefault ? 'saved as default' : 'this run only'}`
                            );
                          }
                        }}
                      >
                        <option value="">
                          {group.canUseAllAssignedRooms
                            ? 'Add room / use all rooms…'
                            : `Add room: ${(group.roomCandidates || [])[0]?.name || 'pick…'}`}
                        </option>
                        {group.canUseAllAssignedRooms && (
                          <option value="all_assigned_rooms">Use all assigned rooms</option>
                        )}
                        {(group.roomCandidates || []).map(r => (
                          <option key={r.id} value={r.id}>
                            Add room: {r.name}{r.seats ? ` (${r.seats} seats)` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  </article>
                );
              }

              return null;
            })}
          </div>
        )}

        {needsNotDiagnosedFallback && (
          <article className="tgen-failed-row" key="not-diagnosed">
            <div className="tgen-failed-copy">
              <strong>Not diagnosed</strong>
              <small>
                {firstViolationMsg || run.diagnosis?.message || 'The solver stopped without isolating a specific rule or data cause.'}
              </small>
            </div>
            <div className="tgen-failed-action">
              <button type="button" className="tgen-btn" onClick={() => onNavigate?.('HOD Assignment Sheets')}>
                Open HOD sheet
              </button>
            </div>
          </article>
        )}

        {!hasDecisionBlock && otherDataRows.map(item => (
          <article className="tgen-failed-row" key={item.id}>
            <div className="tgen-failed-copy">
              <strong>{item.title}</strong>
              <small>
                {item.detail}
                {item.affectedCount ? ` Blocks ${item.affectedCount} classes.` : ''}
              </small>
            </div>
            <div className="tgen-failed-action">
              {item.action === 'room_plan' ? (
                <button type="button" className="tgen-btn" onClick={() => onRoomPlan(item.suggestedRoomPlan || 'all_assigned_rooms')}>
                  Use all assigned rooms
                </button>
              ) : item.action === 'rooms_labs' ? (
                <button type="button" className="tgen-btn" onClick={() => onNavigate?.('Rooms and Labs')}>
                  Open Rooms and Labs
                </button>
              ) : item.action === 'rules_checks' ? (
                <button type="button" className="tgen-btn" onClick={() => onNavigate?.('Rules and checks')}>
                  Open Rules and checks
                </button>
              ) : (
                <button type="button" className="tgen-btn" onClick={() => onNavigate?.('HOD Assignment Sheets')}>
                  Open HOD sheet
                </button>
              )}
            </div>
          </article>
        ))}
      </div>

      <footer className="tgen-failed-footer">
        <div className="tgen-failed-options">
          <label>
            <input
              type="checkbox"
              checked={saveDefault}
              onChange={event => setSaveDefault(event.target.checked)}
            />
            Save as default
          </label>
          {readyCount > 0 && (
            <span className="tgen-ready-meta">
              {readyCount} {readyCount === 1 ? 'change' : 'changes'} ready · {saveDefault ? 'save as default' : 'this run only'} ·{' '}
              <button type="button" className="tgen-reset-link" onClick={() => resetFix(null)}>
                Reset all
              </button>
            </span>
          )}
          <button
            type="button"
            className="tgen-failed-link"
            onClick={() => setShowUnplaced(open => !open)}
          >
            Show {n} unplaced classes <ChevronDown size={14} className={showUnplaced ? 'open' : ''} />
          </button>
          <button type="button" className="tgen-failed-link" onClick={copy}>
            <Copy size={14} />{copyNotice || 'Copy details'}
          </button>
        </div>
        <div className="tgen-failed-buttons">
          <button
            type="button"
            className="tgen-btn"
            disabled={actionBusy || !(run.bestDraftId || run.id)}
            onClick={bestEffort}
          >
            Best effort instead
          </button>
          <button
            type="button"
            className="tgen-btn primary"
            disabled={actionBusy}
            onClick={runAgain}
          >
            Run again
          </button>
        </div>
      </footer>

      {actionError && <p role="alert" className="tgen-failed-diagnosis-time">{actionError}</p>}

      {showUnplaced && (
        <div className="tgen-failed-unplaced">
          {subjects.map(item => (
            <div key={`${item.code}:${item.subject}`}>
              <strong>{item.subject}{item.code ? ` (${item.code})` : ''}</strong>
              <span>{item.count} class{item.count === 1 ? '' : 'es'} · {(item.sections || []).join(', ') || 'Section unavailable'}</span>
            </div>
          ))}
        </div>
      )}

      <small className="tgen-failed-diagnosis-time">
        Cause diagnosis took {Number(diagnosis.diagnosisMs) || 0} ms. Solver stages took {((Number(run.elapsedMs) || 0) / 1000).toFixed(2)}s.
      </small>
    </section>
  );
}
