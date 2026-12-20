/**
 * Shared room-count plan evaluation mirroring solver/room_count.py (evaluate_room_count).
 * Uses n from ALL classes sharing the room pool, never from a single year.
 */

const K_BY_RULE = {
  all_assigned_rooms: null,
  n_minus_1: 1,
  n_minus_2: 2,
  n_minus_3: 3,
};

export function evaluateRoomCountPlan({
  classes = [],
  assignedRoomCount = 0,
  yearsWithRooms = null,
  rule = 'all_assigned_rooms',
  weekSlots = 36,
  classroomDemand = null,
  serverRoomCount = null,
} = {}) {
  const normalizedRule = Object.prototype.hasOwnProperty.call(K_BY_RULE, rule) ? rule : 'all_assigned_rooms';
  const k = K_BY_RULE[normalizedRule];
  const assigned = Math.max(0, Number(assignedRoomCount) || 0);

  // n = all distinct (year, section) classes sharing the rooms (matches room_count.py collegeSectionCount)
  const uniqueSections = new Set(
    (classes || []).map(c => `${c.year_number ?? c.year ?? ''}:${c.section_name ?? c.code ?? c.id ?? ''}`)
  );
  const configuredN = Number(serverRoomCount?.classesCount) || uniqueSections.size;
  const n = Math.max(
    configuredN > 0 ? configuredN : (k != null ? assigned + k : assigned),
    assigned
  );

  const policyRooms = k != null && n ? Math.max(1, n - k) : assigned;
  const planned = k != null && assigned ? Math.min(policyRooms, assigned) : policyRooms;
  const slots = Math.max(1, Number(weekSlots) || 36);

  // Count weekly classroom demand only for years that currently have rooms assigned
  // (years with no rooms yet are checked when their timetables are generated).
  const activeYearSet = Array.isArray(yearsWithRooms) && yearsWithRooms.length
    ? new Set(yearsWithRooms.map(Number))
    : null;
  const demandClasses = activeYearSet
    ? (classes || []).filter(c => activeYearSet.has(Number(c.year_number ?? c.year)))
    : (classes || []);
  const demandSections = new Set(
    demandClasses.map(c => `${c.year_number ?? c.year ?? ''}:${c.section_name ?? c.code ?? c.id ?? ''}`)
  );
  const activeSectionsCount = Math.max(1, demandSections.size || assigned);
  const demand = classroomDemand != null
    ? Math.max(0, Number(classroomDemand))
    : (serverRoomCount?.demand != null
        ? Math.max(0, Number(serverRoomCount.demand))
        : Math.round(activeSectionsCount * Math.max(1, Math.round(slots * 0.72))));

  const capacity = planned * slots;
  const minRoomsNeeded = Math.max(1, Math.ceil(demand / slots));
  const capacityShortfall = k != null && n ? Math.max(0, demand - capacity) : 0;
  const works = planned >= minRoomsNeeded && capacityShortfall === 0 && (assigned > 0 || demand === 0);

  return {
    rule: normalizedRule,
    k: k || 0,
    n,
    assigned,
    planned,
    weekSlots: slots,
    demand,
    capacity,
    minRoomsNeeded,
    capacityShortfall,
    works,
  };
}

export function evaluateAllRoomPlans(params) {
  return {
    all_assigned_rooms: evaluateRoomCountPlan({ ...params, rule: 'all_assigned_rooms' }),
    n_minus_2: evaluateRoomCountPlan({ ...params, rule: 'n_minus_2' }),
    n_minus_3: evaluateRoomCountPlan({ ...params, rule: 'n_minus_3' }),
  };
}
