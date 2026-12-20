import React, { useMemo, useState } from 'react';
import { evaluateAllRoomPlans } from './roomCountPlan.js';

const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI'];
const roomLabel = room => String(room.room_name || room.room_code || room.id || '').replace(/^Room\s*/i, '');
const emptyFacilities = { fans: 0, lights: 0, projector: false, smartBoard: false, airConditioning: false, other: '' };

function yearRoman(y) {
  return ROMAN[Number(y)] || String(y);
}

function formatYearList(years) {
  const labels = years.map(yearRoman);
  if (labels.length === 0) return '';
  if (labels.length === 1) return `Year ${labels[0]}`;
  if (labels.length === 2) return `Years ${labels[0]} and ${labels[1]}`;
  return `Years ${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

function facilityChips(f = {}) {
  const chips = [];
  if (f.projector) chips.push('Projector');
  if (f.smartBoard) chips.push('Smart board');
  if (f.airConditioning) chips.push('AC');
  if (Number(f.fans) > 0) chips.push(`${f.fans} fans`);
  if (Number(f.lights) > 0) chips.push(`${f.lights} lights`);
  if (f.other && String(f.other).trim()) chips.push(String(f.other).trim());
  return chips;
}

export function RoomsCompactTab({
  classes = [],
  rooms = [],
  home = {},
  borrow = true,
  roomCountRule = 'all_assigned_rooms',
  roomCapacities = {},
  roomFacilities = {},
  saveState = 'saved', // 'saved' | 'saving' | 'error'
  saveError = '',
  busy = false,
  serverRoomCount = null,
  onToggleBorrow,
  onChangeRoomCountRule,
  onAddExistingRoom,
  onCreateAndAddRoom,
  onRemoveRoom,
  onUpdateCapacity,
  onUpdateFacilities,
  onRetrySave,
  onNavigate,
}) {
  const [editingSeatsRoomId, setEditingSeatsRoomId] = useState(null);
  const [seatsDraft, setSeatsDraft] = useState('');
  const [facilityModal, setFacilityModal] = useState(null);
  const [facilityDraft, setFacilityDraft] = useState(null);
  const [addYearOpen, setAddYearOpen] = useState(null);
  const [newRoomName, setNewRoomName] = useState('');
  const [newRoomSeats, setNewRoomSeats] = useState('');

  // Real years discovered dynamically from classes & home (never hard-coded)
  const allYears = useMemo(() => {
    const yrs = new Set();
    for (const c of classes) {
      const y = Number(c.year_number ?? c.year);
      if (Number.isInteger(y) && y > 0) yrs.add(y);
    }
    for (const [k, ids] of Object.entries(home || {})) {
      const y = Number(k);
      if (Number.isInteger(y) && y > 0 && Array.isArray(ids) && ids.length > 0) yrs.add(y);
    }
    return yrs.size ? [...yrs].sort((a, b) => a - b) : [1, 2, 3, 4];
  }, [classes, home]);

  const sectionsByYear = useMemo(() => {
    const map = new Map();
    for (const c of classes) {
      const y = Number(c.year_number ?? c.year);
      if (!Number.isInteger(y) || y <= 0) continue;
      const label = String(c.section_name || c.code || c.class_code || '').trim();
      if (!label) continue;
      if (!map.has(y)) map.set(y, new Set());
      map.get(y).add(label);
    }
    const out = new Map();
    for (const [y, set] of map.entries()) {
      out.set(y, [...set].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })));
    }
    return out;
  }, [classes]);

  const roomById = useMemo(() => new Map(rooms.map(r => [String(r.id), r])), [rooms]);

  const yearRows = useMemo(() => {
    return allYears.map(y => {
      const ids = Array.isArray(home[y]) ? home[y] : [];
      const rowRooms = ids.map(id => roomById.get(String(id))).filter(Boolean);
      const secs = sectionsByYear.get(y) || [];
      return { year: y, sections: secs, rooms: rowRooms };
    });
  }, [allYears, home, roomById, sectionsByYear]);

  const yearsWithRooms = useMemo(
    () => yearRows.filter(r => r.rooms.length > 0).map(r => r.year),
    [yearRows]
  );

  const yearsWithoutRooms = useMemo(
    () => yearRows.filter(r => r.rooms.length === 0).map(r => r.year),
    [yearRows]
  );

  const assignedUniqueIds = useMemo(() => {
    const set = new Set();
    for (const ids of Object.values(home || {})) {
      for (const id of ids || []) {
        if (roomById.has(String(id))) set.add(String(id));
      }
    }
    return set;
  }, [home, roomById]);

  const assignedCount = assignedUniqueIds.size || rooms.filter(r => r.active !== false).length;

  const plans = useMemo(
    () => evaluateAllRoomPlans({
      classes,
      assignedRoomCount: assignedCount,
      yearsWithRooms,
      serverRoomCount,
    }),
    [classes, assignedCount, yearsWithRooms, serverRoomCount]
  );
  const selectedPlan = plans[roomCountRule] || plans.all_assigned_rooms;

  const commitSeats = (roomId) => {
    const trimmed = String(seatsDraft).trim();
    const val = trimmed === '' ? '' : Number(trimmed);
    if (trimmed !== '' && (!Number.isInteger(val) || val < 1 || val > 5000)) {
      setEditingSeatsRoomId(null);
      return;
    }
    onUpdateCapacity?.(roomId, trimmed === '' ? '' : val);
    setEditingSeatsRoomId(null);
  };

  const openFacilities = (year, room) => {
    setFacilityModal({ year, roomId: room.id, roomName: roomLabel(room) });
    setFacilityDraft({ ...emptyFacilities, ...(roomFacilities[room.id] || room.facilities || {}) });
  };

  const saveFacilities = () => {
    if (!facilityModal || !facilityDraft) return;
    onUpdateFacilities?.(facilityModal.roomId, { ...facilityDraft });
    setFacilityModal(null);
    setFacilityDraft(null);
  };

  const handleCreateRoom = async (e, year) => {
    e.preventDefault();
    const name = newRoomName.trim();
    if (!name) return;
    const seats = newRoomSeats.trim() === '' ? null : Number(newRoomSeats.trim());
    await onCreateAndAddRoom?.({ name, seats, year });
    setNewRoomName('');
    setNewRoomSeats('');
    setAddYearOpen(null);
  };

  return (
    <div className="rl-ref-wrap">
      <div className="rl-ref-inner-card">
        {/* Header: Home classrooms by year + green pill switch */}
        <div className="rl-ref-head">
          <div>
            <h2>Home classrooms by year</h2>
            <p>Choose the default classrooms for each year. Sections get their room from this list when the timetable is generated.</p>
          </div>
          <label className="rl-pill-toggle">
            <input
              type="checkbox"
              checked={borrow}
              disabled={busy}
              onChange={e => onToggleBorrow?.(e.target.checked)}
            />
            <span className="rl-pill-track" aria-hidden="true">
              <span className="rl-pill-thumb" />
            </span>
            <span>Allow a class to borrow a free room from another year</span>
          </label>
        </div>

        {/* Main 4-column table */}
        <div className="rl-ref-table-wrap">
          <table className="rl-ref-table">
            <thead>
              <tr>
                <th style={{ width: '11%' }}>YEAR</th>
                <th style={{ width: '18%' }}>CLASSES</th>
                <th style={{ width: '31%' }}>HOME CLASSROOMS</th>
                <th style={{ width: '40%' }}>FACILITIES (OPTIONAL)</th>
              </tr>
            </thead>
            <tbody>
              {yearRows.map(row => {
                const assignedSet = new Set(row.rooms.map(r => String(r.id)));
                const availableToAdd = rooms.filter(r => r.active !== false && !assignedSet.has(String(r.id)));
                return (
                  <tr key={row.year}>
                    <td className="rl-ref-year-cell">YEAR {yearRoman(row.year)}</td>
                    <td className="rl-ref-classes-cell">
                      {row.sections.length ? (
                        <div className="rl-sec-badges">
                          {row.sections.map(sec => (
                            <span key={sec} className="rl-sec-badge">{sec}</span>
                          ))}
                        </div>
                      ) : (
                        <span className="rl-muted-text">No classes</span>
                      )}
                    </td>
                    <td className="rl-ref-rooms-cell">
                      <div className="rl-room-stack">
                        {row.rooms.map(room => {
                          const rawCap = roomCapacities[room.id] !== undefined ? roomCapacities[room.id] : room.capacity;
                          const hasSeats = rawCap !== '' && rawCap !== null && rawCap !== undefined && Number(rawCap) > 0;
                          const isEditingSeats = editingSeatsRoomId === room.id;
                          return (
                            <div
                              key={room.id}
                              className={`rl-room-bar ${hasSeats ? 'set' : 'unset'}`}
                            >
                              <span className="rl-room-bar-main">
                                <strong>{roomLabel(room)}</strong>
                                {isEditingSeats ? (
                                  <input
                                    type="number"
                                    min="1"
                                    max="5000"
                                    autoFocus
                                    aria-label={`Seats for ${roomLabel(room)}`}
                                    className="rl-seats-input"
                                    value={seatsDraft}
                                    onChange={e => setSeatsDraft(e.target.value)}
                                    onBlur={() => commitSeats(room.id)}
                                    onKeyDown={e => {
                                      if (e.key === 'Enter') commitSeats(room.id);
                                      if (e.key === 'Escape') setEditingSeatsRoomId(null);
                                    }}
                                  />
                                ) : (
                                  <button
                                    type="button"
                                    className={`rl-room-seats-trigger ${hasSeats ? '' : 'unset'}`}
                                    onClick={() => {
                                      setEditingSeatsRoomId(room.id);
                                      setSeatsDraft(hasSeats ? String(rawCap) : '');
                                    }}
                                  >
                                    {hasSeats ? `${rawCap} seats` : 'seats not set'}
                                  </button>
                                )}
                              </span>
                              <button
                                type="button"
                                className="rl-room-bar-remove"
                                aria-label={`Remove ${roomLabel(room)} from Year ${yearRoman(row.year)}`}
                                onClick={() => onRemoveRoom?.(row.year, room.id)}
                              >
                                ×
                              </button>
                            </div>
                          );
                        })}

                        <div className="rl-add-room-control">
                          <select
                            aria-label={`Add room for Year ${yearRoman(row.year)}`}
                            className="rl-add-room-select"
                            value=""
                            disabled={busy}
                            onChange={e => {
                              if (e.target.value === '__new__') {
                                setAddYearOpen(row.year);
                                setNewRoomName('');
                                setNewRoomSeats('');
                              } else if (e.target.value) {
                                onAddExistingRoom?.(row.year, e.target.value);
                              }
                            }}
                          >
                            <option value="">+ Add room</option>
                            {availableToAdd.map(r => (
                              <option key={r.id} value={r.id}>
                                {roomLabel(r)}{r.capacity ? ` · ${r.capacity} seats` : ''}
                              </option>
                            ))}
                            <option value="__new__">+ Create new classroom…</option>
                          </select>
                        </div>

                        {addYearOpen === row.year && (
                          <form className="rl-mini-create" onSubmit={e => handleCreateRoom(e, row.year)}>
                            <input
                              placeholder="Room (e.g. 205)"
                              value={newRoomName}
                              onChange={e => setNewRoomName(e.target.value)}
                              autoFocus
                            />
                            <input
                              type="number"
                              min="1"
                              max="5000"
                              placeholder="Seats"
                              value={newRoomSeats}
                              onChange={e => setNewRoomSeats(e.target.value)}
                            />
                            <button type="submit" className="rl-primary-sm" disabled={busy || !newRoomName.trim()}>Add</button>
                            <button type="button" className="rl-secondary-sm" onClick={() => setAddYearOpen(null)}>Cancel</button>
                          </form>
                        )}
                      </div>
                    </td>
                    <td className="rl-ref-fac-cell">
                      {row.rooms.length ? (
                        <div className="rl-fac-stack">
                          {row.rooms.map(room => {
                            const chips = facilityChips(roomFacilities[room.id] || room.facilities || {});
                            return (
                              <div key={room.id} className="rl-fac-row">
                                {chips.length > 0 ? (
                                  chips.map(label => <span key={label} className="rl-fac-chip">{label}</span>)
                                ) : (
                                  <span className="rl-muted-text">No facilities</span>
                                )}
                                <button
                                  type="button"
                                  className="rl-fac-add"
                                  onClick={() => openFacilities(row.year, room)}
                                >
                                  + Facility
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <span className="rl-muted-text">Add a room first</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {yearsWithoutRooms.length > 0 && (
          <p className="rl-ref-note">
            Home classrooms are not set for {formatYearList(yearsWithoutRooms)}. Those years are checked when you generate their timetables.
          </p>
        )}

        {/* Room count plan segmented strip */}
        <div className="rl-ref-plan-row">
          <div>
            <h3>Room count plan</h3>
            <p>How many classrooms ordinary classes may use at the same time. Labs and away blocks free the rest.</p>
          </div>
          <div className="rl-plan-seg" role="radiogroup" aria-label="Room count plan">
            <button
              type="button"
              role="radio"
              aria-checked={roomCountRule === 'all_assigned_rooms'}
              className={roomCountRule === 'all_assigned_rooms' ? 'active' : ''}
              onClick={() => onChangeRoomCountRule?.('all_assigned_rooms')}
            >
              Use all assigned rooms
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={roomCountRule === 'n_minus_2'}
              className={roomCountRule === 'n_minus_2' ? 'active' : ''}
              onClick={() => onChangeRoomCountRule?.('n_minus_2')}
            >
              <strong>n − 2</strong> · {plans.n_minus_2.planned} rooms · safer
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={roomCountRule === 'n_minus_3'}
              className={roomCountRule === 'n_minus_3' ? 'active' : ''}
              onClick={() => onChangeRoomCountRule?.('n_minus_3')}
            >
              <strong>n − 3</strong> · {plans.n_minus_3.planned} rooms · tightest
            </button>
          </div>
        </div>

        {!selectedPlan.works && (
          <div className="rl-plan-result bad" style={{ marginTop: 10 }}>
            <span>
              Only {selectedPlan.planned} rooms, but at least {selectedPlan.minRoomsNeeded} are needed.
            </span>
            {roomCountRule !== 'all_assigned_rooms' && (
              <button
                type="button"
                className="rl-oneclick-fix"
                onClick={() => onChangeRoomCountRule?.('all_assigned_rooms')}
              >
                Use all assigned rooms
              </button>
            )}
          </div>
        )}
      </div>

      {/* Footer */}
      <footer className="rl-compact-footer">
        <div className="rl-footer-left">
          Room allotment is generated after you publish the timetable.{' '}
          <button
            type="button"
            className="rl-footer-link"
            onClick={() => onNavigate?.('Generate and Review')}
          >
            Go to Generate and Review ›
          </button>
        </div>
        <div className="rl-footer-right" role="status">
          {saveState === 'saving' && <span className="rl-save-status">Saving…</span>}
          {saveState === 'saved' && <span className="rl-save-status ok">All changes saved</span>}
          {saveState === 'error' && (
            <span className="rl-save-status err">
              {saveError || 'Could not save changes.'}{' '}
              <button type="button" className="rl-why-link" onClick={() => onRetrySave?.()}>
                Retry
              </button>
            </span>
          )}
        </div>
      </footer>

      {/* Facility modal */}
      {facilityModal && facilityDraft && (
        <div className="rl-facility-backdrop">
          <section className="rl-facility-dialog" role="dialog" aria-modal="true" aria-label={`Room ${facilityModal.roomName} facilities`}>
            <header>
              <h2>Room {facilityModal.roomName} · Facilities</h2>
              <button type="button" aria-label="Close" onClick={() => setFacilityModal(null)}>×</button>
            </header>
            <label>
              Ceiling fans
              <input type="number" min="0" value={facilityDraft.fans ?? 0} onChange={e => setFacilityDraft(d => ({ ...d, fans: Number(e.target.value) }))} />
            </label>
            <label>
              Tube lights
              <input type="number" min="0" value={facilityDraft.lights ?? 0} onChange={e => setFacilityDraft(d => ({ ...d, lights: Number(e.target.value) }))} />
            </label>
            {[['projector', 'Projector'], ['smartBoard', 'Smart board'], ['airConditioning', 'Air conditioning']].map(([key, label]) => (
              <label className="rl-facility-toggle" key={key}>
                <span>{label}</span>
                <input type="checkbox" checked={Boolean(facilityDraft[key])} onChange={e => setFacilityDraft(d => ({ ...d, [key]: e.target.checked }))} />
              </label>
            ))}
            <label>
              Other facility
              <input value={facilityDraft.other || ''} onChange={e => setFacilityDraft(d => ({ ...d, other: e.target.value }))} />
            </label>
            <footer>
              <button type="button" className="rl-secondary" onClick={() => setFacilityModal(null)}>Cancel</button>
              <button type="button" className="rl-primary" onClick={saveFacilities}>Save</button>
            </footer>
          </section>
        </div>
      )}
    </div>
  );
}
