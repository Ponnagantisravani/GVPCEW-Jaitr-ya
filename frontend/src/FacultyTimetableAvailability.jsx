import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import './faculty-timetable-availability.css';

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const PERIODS = Array.from({ length: 12 }, (_, index) => index + 1);
const newAvailability = () => ({ preset: 'any', days: [1, 2, 3, 4, 5, 6], maxPerDay: 6, maxPerWeek: 24, firstPeriodLimit: 1, availableSlots: [], unavailableSlots: [] });
const slotKey = ([day, period]) => `${day}:${period}`;

export function FacultyTimetableAvailability() {
  const currentYear = new Date().getFullYear();
  const [academicYear, setAcademicYear] = useState(`${currentYear}-${currentYear + 1}`);
  const [semester, setSemester] = useState(1);
  const [availability, setAvailability] = useState(newAvailability);
  const [faculty, setFaculty] = useState(null);
  const [periodCount, setPeriodCount] = useState(7);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let live = true;
    setBusy(true);
    setError('');
    setNotice('');
    api.get('/faculty/timetable-availability', { params: { academicYear, semester } })
      .then(({ data }) => {
        if (!live) return;
        setFaculty(data.faculty);
        setPeriodCount(Math.max(1, Math.min(12, Number(data.periodCount) || 7)));
        setAvailability({ ...newAvailability(), ...(data.availability || {}) });
      })
      .catch((requestError) => {
        if (live) setError(requestError.response?.data?.message || 'Your availability could not be loaded.');
      })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [academicYear, semester, reload]);

  function toggleDay(day) {
    setAvailability(current => {
      const days = current.days.includes(day) ? current.days.filter(value => value !== day) : [...current.days, day];
      const keep = slots => (slots || []).filter(([slotDay]) => days.includes(slotDay));
      return { ...current, days, availableSlots: keep(current.availableSlots), unavailableSlots: keep(current.unavailableSlots) };
    });
  }

  function toggleSlot(day, period, field) {
    const key = `${day}:${period}`;
    setAvailability(current => {
      const slots = current[field] || [];
      const next = slots.some(slot => slotKey(slot) === key)
        ? slots.filter(slot => slotKey(slot) !== key)
        : [...slots, [day, period]];
      return { ...current, [field]: next };
    });
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { data } = await api.put('/faculty/timetable-availability', { academicYear: academicYear.trim(), semester: Number(semester), availability });
      setAvailability({ ...newAvailability(), ...data.availability });
      setNotice('Your timetable availability was saved. The coordinator can generate the timetable using these restrictions.');
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Your availability could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  const slotField = availability.preset === 'busy' ? 'unavailableSlots' : 'availableSlots';
  const slotLabel = availability.preset === 'busy' ? 'Mark periods when you are unavailable' : 'Select the periods when you can teach';

  return <main className="faculty-availability">
    <header><p>FACULTY PORTAL</p><h1>Timetable availability</h1><span>Submit your teaching days and time restrictions for timetable generation.</span></header>
    <form className="faculty-availability-card" onSubmit={save}>
      <div className="faculty-availability-title"><div><h2>{faculty?.full_name || 'Your availability'}</h2><p>{faculty?.department || 'Your department'}{faculty?.employee_code ? ` · ${faculty.employee_code}` : ''}</p></div><button type="button" className="faculty-availability-refresh" disabled={busy} onClick={() => setReload(value => value + 1)}>Refresh</button></div>
      <div className="faculty-availability-scope">
        <label>Academic year<input required value={academicYear} maxLength={40} placeholder="2026-2027" onChange={event => setAcademicYear(event.target.value)} /></label>
        <label>Semester<select value={semester} onChange={event => setSemester(Number(event.target.value))}>{Array.from({ length: 8 }, (_, index) => <option key={index + 1} value={index + 1}>Semester {index + 1}</option>)}</select></label>
      </div>
      <fieldset className="faculty-availability-fieldset"><legend>When can you teach?</legend><div className="faculty-availability-presets">
        {[['any', 'Any working time'], ['mornings', 'Mornings only'], ['afternoons', 'Afternoons only'], ['custom', 'Only selected periods'], ['busy', 'Unavailable at selected periods']].map(([value, label]) => <label key={value} className={availability.preset === value ? 'selected' : ''}><input type="radio" name="availability-preset" value={value} checked={availability.preset === value} onChange={() => setAvailability(current => ({ ...current, preset: value }))} />{label}</label>)}
      </div></fieldset>
      <fieldset className="faculty-availability-fieldset"><legend>Days you can work</legend><div className="faculty-availability-days">{DAYS.map((day, index) => <label key={day}><input type="checkbox" checked={availability.days.includes(index + 1)} onChange={() => toggleDay(index + 1)} />{day}</label>)}</div></fieldset>
      {(availability.preset === 'custom' || availability.preset === 'busy') && <fieldset className="faculty-availability-fieldset"><legend>{slotLabel}</legend><p className="faculty-availability-help">Choose days above, then tick the periods. Period numbers follow the coordinator’s Working hours settings ({periodCount} periods per day).</p><div className="faculty-availability-grid" style={{ gridTemplateColumns: `78px repeat(${periodCount}, minmax(34px, 1fr))` }} role="group" aria-label={slotLabel}><span></span>{PERIODS.slice(0, periodCount).map(period => <b key={`head-${period}`}>P{period}</b>)}{DAYS.map((day, dayIndex) => availability.days.includes(dayIndex + 1) && <React.Fragment key={day}><b>{day}</b>{PERIODS.slice(0, periodCount).map(period => { const selected = (availability[slotField] || []).some(slot => slotKey(slot) === `${dayIndex + 1}:${period}`); return <label key={`${day}-${period}`} title={`${day}, period ${period}`}><input type="checkbox" checked={selected} onChange={() => toggleSlot(dayIndex + 1, period, slotField)} aria-label={`${day}, period ${period}`} /><span className="sr-only">{day}, period {period}</span></label>; })}</React.Fragment>)}</div></fieldset>}
      <div className="faculty-availability-limits"><label>Maximum periods per day<input type="number" min="1" max="12" value={availability.maxPerDay} onChange={event => setAvailability(current => ({ ...current, maxPerDay: Number(event.target.value) }))} /></label><label>Maximum periods per week<input type="number" min="1" max="60" value={availability.maxPerWeek} onChange={event => setAvailability(current => ({ ...current, maxPerWeek: Number(event.target.value) }))} /></label><label>Maximum first periods per week<input type="number" min="0" max="6" value={availability.firstPeriodLimit} onChange={event => setAvailability(current => ({ ...current, firstPeriodLimit: Number(event.target.value) }))} /></label></div>
      <p className="faculty-availability-note">Your availability is treated as a strict timetable restriction. If it conflicts with your assigned subjects or other teachers’ restrictions, the generator will report that it cannot place the affected classes.</p>
      {(error || notice) && <p className={`faculty-availability-message ${error ? 'is-error' : 'is-success'}`} role={error ? 'alert' : 'status'}>{error || notice}</p>}
      <footer><button className="faculty-availability-save" type="submit" disabled={busy || !academicYear.trim() || !availability.days.length}>{busy ? 'Saving…' : 'Save my availability'}</button></footer>
    </form>
  </main>;
}
