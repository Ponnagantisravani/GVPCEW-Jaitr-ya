/**
 * Pure snapshot transformation helpers for failed-run inline fixes.
 * Never mutates HOD rows; only overlays run-level overrides on top of a cloned solver snapshot.
 */

export function applyFixToSnapshot(snapshot, fix = {}) {
  const kind = String(fix.kind || '');
  const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
  const teachers = Array.isArray(snapshot.teachers) ? snapshot.teachers : [];
  const rooms = Array.isArray(snapshot.rooms) ? snapshot.rooms : [];
  const rules = Array.isArray(snapshot.ruleSnapshot) ? snapshot.ruleSnapshot : [];
  const task = fix.taskKey ? tasks.find(t => String(t.key) === String(fix.taskKey)) : null;

  if (kind === 'add_lab_room') {
    if (!task || !fix.roomId) return snapshot;
    const rid = String(fix.roomId);
    const currentRoomIds = Array.isArray(task.roomIds) ? task.roomIds.map(String) : [];
    if (!currentRoomIds.includes(rid)) task.roomIds = [...currentRoomIds, rid];
    const currentGroups = Array.isArray(task.roomGroups) && task.roomGroups.length
      ? task.roomGroups.map(g => g.map(String))
      : currentRoomIds.map(id => [id]);
    if (!currentGroups.some(g => g.length === 1 && g[0] === rid)) {
      task.roomGroups = [...currentGroups, [rid]];
    }
    const roomObj = rooms.find(r => String(r.id) === rid);
    if (roomObj && roomObj.active === false) roomObj.active = true;
    return snapshot;
  }

  if (kind === 'change_teacher') {
    if (!task) return snapshot;
    const tids = Array.isArray(task.teacherIds) ? [...task.teacherIds.map(String)] : [];
    const sids = Array.isArray(task.secondPersonIds) ? [...task.secondPersonIds.map(String)] : [];
    if (fix.teacherId) {
      if (tids.length) tids[0] = String(fix.teacherId);
      else tids.push(String(fix.teacherId));
    }
    if (fix.assistantId) {
      if (tids.length > 1) tids[1] = String(fix.assistantId);
      else if (sids.length) sids[0] = String(fix.assistantId);
      else sids.push(String(fix.assistantId));
    }
    task.teacherIds = tids;
    task.secondPersonIds = sids;
    return snapshot;
  }

  if (kind === 'free_teacher_time') {
    const day = Number(fix.day);
    const start = Number(fix.startPeriod);
    const length = Math.max(1, Number(fix.periodCount || task?.periodCount || 3));
    const end = Number(fix.endPeriod) || (start + length - 1);
    if (!day || !start) return snapshot;
    const targetTids = new Set(
      (fix.teacherIds && fix.teacherIds.length ? fix.teacherIds : [
        ...(task?.teacherIds || []),
        ...(task?.secondPersonIds || []),
        ...(fix.teacherId ? [fix.teacherId] : [])
      ]).map(String)
    );
    const freedPeriods = new Set(Array.from({ length: end - start + 1 }, (_, i) => start + i));
    for (const teacher of teachers) {
      if (!targetTids.has(String(teacher.id))) continue;
      if (Array.isArray(teacher.unavailableSlots)) {
        teacher.unavailableSlots = teacher.unavailableSlots.filter(
          slot => !(Number(slot[0]) === day && freedPeriods.has(Number(slot[1])))
        );
      }
      if (Array.isArray(teacher.availableSlots)) {
        const existing = new Set(teacher.availableSlots.map(slot => `${Number(slot[0])}:${Number(slot[1])}`));
        for (const p of freedPeriods) {
          if (!existing.has(`${day}:${p}`)) teacher.availableSlots.push([day, p]);
        }
      }
    }
    if (Array.isArray(snapshot.blockedSlots)) {
      snapshot.blockedSlots = snapshot.blockedSlots.filter(
        b => !(b.teacherId && targetTids.has(String(b.teacherId)) && Number(b.day) === day && freedPeriods.has(Number(b.period)))
      );
    }
    return snapshot;
  }

  if (kind === 'more_start_periods') {
    const extraStarts = Array.isArray(fix.extraStarts) ? fix.extraStarts : [];
    const tokens = extraStarts.map(s => `P${Number(s.startPeriod)}`).filter(Boolean);
    if (!tokens.length) return snapshot;
    for (const rule of rules) {
      const code = String(rule.evaluator_key || rule.rule_code || '');
      if (code === 'lab_start_slots' && rule.params && Array.isArray(rule.params.starts)) {
        rule.params = { ...rule.params, starts: [...new Set([...rule.params.starts, ...tokens])] };
      }
    }
    return snapshot;
  }

  if (kind === 'raise_teacher_limit') {
    const tid = String(fix.teacherId || '');
    const newLimit = Number(fix.newLimit);
    if (!tid || !Number.isFinite(newLimit) || newLimit < 1) return snapshot;
    const teacher = teachers.find(t => String(t.id) === tid);
    if (teacher) teacher.maxPerWeek = newLimit;
    return snapshot;
  }

  if (kind === 'move_teacher_period') {
    const toTid = String(fix.toTeacherId || '');
    if (!toTid) return snapshot;
    const targetTask = task || tasks.find(
      t => String(t.type || 'theory').toLowerCase() === 'theory'
        && (t.teacherIds || []).some(id => String(id) === String(fix.teacherId))
    );
    if (targetTask) {
      targetTask.teacherIds = [toTid, ...(targetTask.teacherIds || []).slice(1)];
    }
    return snapshot;
  }

  if (kind === 'add_classroom') {
    if (fix.useAllAssignedRooms || String(fix.roomId) === 'all_assigned_rooms') {
      snapshot.roomCountRule = 'all_assigned_rooms';
      snapshot.roomPoolSettings = { ...(snapshot.roomPoolSettings || {}), roomCountRule: 'all_assigned_rooms' };
      const rcRule = rules.find(r => ['room_count_rule', 'room-plan'].includes(String(r.id || r.rule_code || r.evaluator_key || '')));
      if (rcRule) rcRule.mode = 'ignored';
      snapshot.roomPlanMode = 'ignored';
    } else if (fix.roomId) {
      const rid = String(fix.roomId);
      const roomObj = rooms.find(r => String(r.id) === rid);
      if (roomObj) {
        roomObj.active = true;
      } else {
        rooms.push({ id: rid, name: String(fix.roomName || rid), type: 'classroom', active: true });
      }
    }
    return snapshot;
  }

  return snapshot;
}

export function applyAllFixesToSnapshot(baseSnapshot, fixes = []) {
  const next = structuredClone(baseSnapshot || {});
  for (const fix of fixes) {
    applyFixToSnapshot(next, fix);
  }
  return next;
}
