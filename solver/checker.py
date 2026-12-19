"""Independent deterministic timetable rule checker used by solver post-check,
manual editing in Review, and published Conflict Detection.
"""
from __future__ import annotations

from collections import defaultdict
from copy import deepcopy
from typing import Any

from room_count import DAY_NAMES, evaluate_room_count, extract_half_days, needs_classroom
from block_slots import allowed_start_slots, period_from_start_token, period_segments, section_settings


def _slot_set(raw: Any) -> set[tuple[int, int]]:
    out: set[tuple[int, int]] = set()
    if not raw:
        return out
    for item in raw:
        try:
            if isinstance(item, dict):
                out.add((int(item["day"]), int(item["period"])))
            elif isinstance(item, (list, tuple)) and len(item) >= 2:
                out.add((int(item[0]), int(item[1])))
        except (KeyError, TypeError, ValueError):
            continue
    return out


def _teacher_available_slots(teacher: dict[str, Any], classes: dict[str, dict[str, Any]]) -> set[tuple[int, int]]:
    if teacher.get("availableSlots") is not None:
        return _slot_set(teacher.get("availableSlots"))
    windows: set[tuple[int, int]] = set()
    days = {int(d) for d in teacher.get("days", [1, 2, 3, 4, 5, 6])}
    max_p = max((int(c.get("periodsPerDay", 6)) for c in classes.values()), default=6)
    lunch_after = min((int(c.get("lunchAfter", 3) or 3) for c in classes.values()), default=3)
    preset = str(teacher.get("preset", "any"))
    unavail = _slot_set(teacher.get("unavailableSlots"))
    for d in days:
        for p in range(1, max_p + 1):
            if preset == "mornings" and p > lunch_after:
                continue
            if preset == "afternoons" and p <= lunch_after:
                continue
            if (d, p) not in unavail:
                windows.add((d, p))
    return windows


def _event_rooms(event: dict[str, Any], room_assignments: dict[str, Any] | None) -> list[str]:
    key = str(event.get("key", ""))
    if room_assignments and key in room_assignments:
        vals = room_assignments[key]
        if isinstance(vals, list):
            return list(dict.fromkeys(str(x) for x in vals if x))
        if vals:
            return [str(vals)]
    rooms = [str(x) for x in (event.get("labRoomIds") or []) if x]
    if not rooms and event.get("roomId"):
        rooms = [str(event["roomId"])]
    return list(dict.fromkeys(rooms))


def check_schedule(
    payload: dict[str, Any],
    events: list[dict[str, Any]],
    *,
    room_assignments: dict[str, Any] | None = None,
    require_complete_grid: bool = True,
) -> dict[str, Any]:
    classes = {str(c["id"]): c for c in payload.get("classes", [])}
    teachers = {str(t["id"]): t for t in payload.get("teachers", [])}
    rooms_by_id = {str(r["id"]): r for r in payload.get("rooms", [])}
    tasks = list(payload.get("tasks", []))
    task_by_key = {str(t.get("key", "")): t for t in tasks}
    years = payload.get("years") or []
    active_lab_start_rules = [
        rule for rule in payload.get("ruleSnapshot") or []
        if str(rule.get("evaluator_key") or rule.get("rule_code") or "") == "lab_start_slots"
        and str(rule.get("mode") or "strict") != "ignored"
        and str(rule.get("status") or "active") != "ignored"
        and (rule.get("params") or {}).get("starts")
    ]

    hard: list[dict[str, Any]] = []
    strict_met: list[dict[str, Any]] = []
    preferred_met: list[dict[str, Any]] = []
    preferred_broken: list[dict[str, Any]] = []

    blocked_teachers = {(str(x.get("teacherId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.get("blockedSlots", []) if x.get("teacherId")}
    blocked_rooms = {(str(x.get("roomId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.get("blockedSlots", []) if x.get("roomId")}
    blocked_classes = {(str(x.get("sectionId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.get("blockedSlots", []) if x.get("sectionId")}
    for cid, cls in classes.items():
        for d, p in _slot_set(cls.get("excludedSlots")):
            blocked_classes.add((cid, d, p))

    # 1. Task placement completeness & no blank cells.
    placed_keys = {str(ev.get("key", "")) for ev in events}
    if require_complete_grid and tasks:
        missing = [t for t in tasks if str(t.get("key", "")) not in placed_keys]
        if missing:
            hard.append({
                "code": "weekly_periods_match",
                "label": "No missing or unplaced periods",
                "message": f"{len(missing)} scheduled task(s) are not placed (e.g. {missing[0].get('subjectName') or missing[0].get('key')}).",
                "taskKeys": [str(t.get("key", "")) for t in missing],
            })

    # Occupancy tracking maps.
    section_slots: dict[tuple[str, int, int], list[dict[str, Any]]] = defaultdict(list)
    teacher_slots: dict[tuple[str, int, int], list[dict[str, Any]]] = defaultdict(list)
    room_slots: dict[tuple[str, int, int], list[dict[str, Any]]] = defaultdict(list)
    teacher_daily: dict[tuple[str, int], list[dict[str, Any]]] = defaultdict(list)
    section_labs_day: dict[tuple[str, int], list[dict[str, Any]]] = defaultdict(list)
    teacher_labs_day: dict[tuple[str, int], list[dict[str, Any]]] = defaultdict(list)
    elective_groups: dict[str, set[tuple[int, int]]] = defaultdict(set)

    section_needs_room_by_period: dict[tuple[int, int], set[str]] = defaultdict(set)

    for ev in events:
        key = str(ev.get("key", ""))
        day = int(ev.get("day", 0))
        start = int(ev.get("period", 0))
        length = max(1, int(ev.get("periodCount", 1)))
        kind = str(ev.get("type", "theory")).lower()
        cids = [str(c) for c in (ev.get("classIds") or [])]
        tids = [str(t) for t in (ev.get("teacherIds") or [])]
        aids = [str(t) for t in (ev.get("secondPersonIds") or [])]
        all_staff = list(dict.fromkeys(tids + aids))
        assigned_rooms = _event_rooms(ev, room_assignments)

        for cid in cids:
            cls = classes.get(cid)
            if not cls:
                continue
            allowed_days = {int(d) for d in cls.get("days", [1, 2, 3, 4, 5, 6])}
            max_p = int(cls.get("periodsPerDay", 6))
            if day not in allowed_days or start < 1 or start + length - 1 > max_p:
                hard.append({
                    "code": "outside_time_grid",
                    "label": "Placement inside active time grid",
                    "message": f"{ev.get('subjectName') or key} on Day {day} P{start}–{start+length-1} falls outside {cls.get('name', cid)}'s working schedule.",
                    "taskKeys": [key],
                })
            if kind == "lab":
                declared = int(task_by_key.get(key, {}).get("periodCount") or length)
                if length != declared or length < 2:
                    hard.append({
                        "code": "lab_continuous",
                        "label": "Labs occupy one continuous block",
                        "message": f"{ev.get('subjectName') or key} in {cls.get('name', cid)} is placed for {length} period(s) but its lab block is {declared}. Correct the lab duration in the HOD assignment sheet.",
                        "taskKeys": [key],
                    })
                section_labs_day[(cid, day)].append(ev)

            disallowed = {int(x) for x in (task_by_key.get(key, {}).get("disallowedPeriods") or [])}
            if start in disallowed:
                hard.append({
                    "code": "special_period_placement",
                    "label": "Special period placement rule",
                    "message": f"{ev.get('subjectName') or key} cannot be placed at Period {start}.",
                    "taskKeys": [key],
                })

            for p in range(start, start + length):
                if (cid, day, p) in blocked_classes:
                    hard.append({
                        "code": "blocked_slot",
                        "label": "No excluded or closed section slot",
                        "message": f"{cls.get('name', cid)} cannot be scheduled in blocked slot {DAY_NAMES.get(day, day)} P{p}.",
                        "taskKeys": [key],
                    })
                section_slots[(cid, day, p)].append(ev)
                # Track half-day classroom requirement.
                task_meta = task_by_key.get(key, {})
                outside = not needs_classroom({**task_meta, **{"type": kind}, "outsideClassroom": ev.get("outsideClassroom") or task_meta.get("outsideClassroom")})
                if not outside:
                    section_needs_room_by_period[(day, p)].add(cid)

        if kind in ("lab", "continuous") and length > 1:
            section_starts: list[tuple[str, set[int], list[int]]] = []
            for cid in cids:
                section = classes.get(cid)
                if not section:
                    continue
                settings = section_settings(section, years)
                segments = period_segments(settings, day)
                starts = set(allowed_start_slots(length, segments))
                section_starts.append((
                    str(section.get("name", cid)),
                    starts,
                    sorted({len(segment) for segment in segments}),
                ))
            common_starts = set.intersection(*(starts for _, starts, _ in section_starts)) if section_starts else set()
            if start not in common_starts:
                details = ", ".join(
                    f"{name}: {lengths or 'none'}" for name, _, lengths in section_starts
                ) or "no configured working segments"
                hard.append({
                    "code": "block_start_slot",
                    "label": "Block fits inside one timetable segment",
                    "message": f"{ev.get('subjectName') or key} ({length} periods) in {', '.join(name for name, _, _ in section_starts) or 'the selected section'} starts at P{start}, but its full block does not fit inside one working segment. Segment lengths: {details}. Change periods per day, lunch position, or excluded break slots in the timetable grid settings.",
                    "taskKeys": [key],
                })

        for tid in all_staff:
            teacher_daily[(tid, day)].append(ev)
            if kind == "lab":
                teacher_labs_day[(tid, day)].append(ev)
            for p in range(start, start + length):
                if (tid, day, p) in blocked_teachers:
                    tname = teachers.get(tid, {}).get("name", tid)
                    hard.append({
                        "code": "cross_year_busy",
                        "label": "Published cross-year busy slots",
                        "message": f"{tname} is already booked in another published timetable on {DAY_NAMES.get(day, day)} Period {p}.",
                        "taskKeys": [key],
                    })
                teacher_slots[(tid, day, p)].append(ev)

        batch_size = int(ev.get("batchSize") or task_by_key.get(key, {}).get("batchSize") or 0)
        for rid in assigned_rooms:
            rinfo = rooms_by_id.get(rid, {})
            if rinfo and rinfo.get("active") is False:
                hard.append({
                    "code": "inactive_room",
                    "label": "Active rooms only",
                    "message": f"Room {rinfo.get('name', rid)} is inactive.",
                    "taskKeys": [key],
                })
            if batch_size and rinfo.get("capacity") and batch_size > int(rinfo["capacity"]):
                hard.append({
                    "code": "room_capacity",
                    "label": "Room seating capacity",
                    "message": f"Room {rinfo.get('name', rid)} seats {rinfo['capacity']}, too small for {batch_size} students.",
                    "taskKeys": [key],
                })
            for p in range(start, start + length):
                if (rid, day, p) in blocked_rooms:
                    hard.append({
                        "code": "cross_year_busy",
                        "label": "Room closed or booked in another published timetable",
                        "message": f"Room {rinfo.get('name', rid)} is unavailable on {DAY_NAMES.get(day, day)} Period {p}.",
                        "taskKeys": [key],
                    })
                room_slots[(rid, day, p)].append(ev)

        if kind == "elective" or ev.get("electiveBlockId"):
            akey = str(ev.get("alignmentKey") or key)
            elective_groups[akey].add((day, start))

    # 2. Check section blanks, section clashes, teacher clashes, room clashes.
    if require_complete_grid and classes and tasks:
        for cid, cls in classes.items():
            max_p = int(cls.get("periodsPerDay", 6))
            for day in [int(d) for d in cls.get("days", [1, 2, 3, 4, 5, 6])]:
                for p in range(1, max_p + 1):
                    if (cid, day, p) in blocked_classes:
                        continue
                    if not section_slots[(cid, day, p)]:
                        hard.append({
                            "code": "no_blank_cell",
                            "label": "Zero blank periods in section grid",
                            "message": f"{cls.get('name', cid)} has an empty period at {DAY_NAMES.get(day, day)} Period {p}.",
                            "taskKeys": [],
                        })

    for (cid, day, p), evs in section_slots.items():
        if len(evs) > 1:
            elective_events=[e for e in evs if e.get("type")=="elective" or e.get("electiveBlockId")]
            akeys = {str(e.get("alignmentKey") or e.get("key")) for e in elective_events}
            if not (len(evs) == len(elective_events) and len(akeys) == 1):
                cname = classes.get(cid, {}).get("name", cid)
                hard.append({
                    "code": "no_section_clash",
                    "label": "One event per section period",
                    "message": f"{cname} has overlapping events on {DAY_NAMES.get(day, day)} Period {p}: {', '.join(str(e.get('subjectName') or e.get('key')) for e in evs)}.",
                    "taskKeys": [str(e.get("key", "")) for e in evs],
                })

    for (tid, day, p), evs in teacher_slots.items():
        if len(evs) > 1:
            tname = teachers.get(tid, {}).get("name", tid)
            hard.append({
                "code": "no_teacher_clash",
                "label": "No teacher clashes",
                "message": f"{tname} is double-booked on {DAY_NAMES.get(day, day)} Period {p} ({', '.join(str(e.get('subjectName') or e.get('key')) for e in evs)}).",
                "taskKeys": [str(e.get("key", "")) for e in evs],
            })

    for (rid, day, p), evs in room_slots.items():
        if len(evs) > 1:
            rname = rooms_by_id.get(rid, {}).get("name", rid)
            hard.append({
                "code": "no_room_clash",
                "label": "No room clashes",
                "message": f"Room {rname} is double-booked on {DAY_NAMES.get(day, day)} Period {p} ({', '.join(str(e.get('subjectName') or e.get('key')) for e in evs)}).",
                "taskKeys": [str(e.get("key", "")) for e in evs],
            })

    for (cid, day), evs in section_labs_day.items():
        lab_groups={str(event.get("alignmentKey") or event.get("key")) for event in evs}
        if len(lab_groups) > 1:
            cname = classes.get(cid, {}).get("name", cid)
            hard.append({
                "code": "one_lab_per_day_section",
                "label": "At most one lab block per section per day",
                "message": f"{cname} has {len(lab_groups)} labs on {DAY_NAMES.get(day, day)}.",
                "taskKeys": [str(e.get("key", "")) for e in evs],
            })

    # 3. Planned classroom capacity applies independently at every period.
    room_eval = evaluate_room_count(payload)
    if room_eval["enforced"] and events:
        for slot in room_eval.get("perPeriod", []):
            day, period = int(slot["day"]), int(slot["period"])
            cap = int(slot["maxRoomsAllowed"])
            needed = len(section_needs_room_by_period[(day, period)])
            if needed > cap:
                hard.append({
                    "code": "room_count_rule",
                    "label": f"Room count limit ({room_eval['planLabel']})",
                    "message": (
                        f"{slot['dayName']} Period {period}: {needed} sections need a classroom, "
                        f"exceeding the {room_eval['planLabel']} limit of {cap} active room(s)."
                    ),
                    "taskKeys": [],
                })

    # 4. Elective synchronization & Always rules tracking.
    rules_by_code: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in payload.get("ruleSnapshot") or []:
        rules_by_code[str(r.get("evaluator_key") or r.get("rule_code") or "")].append(r)

    elective_rules = rules_by_code.get("elective_sync", [])
    elective_mode = next((r.get("mode", "strict") for r in elective_rules if r.get("mode") != "ignored"), "ignored" if elective_rules and all(r.get("mode") == "ignored" for r in elective_rules) else "strict")
    if elective_mode != "ignored":
        broken_elec = [(k, sorted(pos)) for k, pos in elective_groups.items() if len(pos) > 1]
        if broken_elec:
            msg = f"Elective {broken_elec[0][0]} sections meet at different times."
            if elective_mode == "strict":
                hard.append({"code": "elective_sync", "label": "Electives share a time", "message": msg, "taskKeys": []})
            else:
                preferred_broken.append({"code": "elective_sync", "label": "Electives share a time", "reason": msg})
        elif elective_groups:
            strict_met.append({"code": "elective_sync", "label": "Electives share a time", "ok": True})

    # 5. Teacher availability & weekly/daily/first-hour rules.
    avail_windows = {tid: _teacher_available_slots(t, classes) for tid, t in teachers.items()}
    for tid, t in teachers.items():
        tname = t.get("name", tid)
        t_evs = [ev for ev in events if tid in [str(x) for x in (ev.get("teacherIds") or [])] or tid in [str(x) for x in (ev.get("secondPersonIds") or [])]]
        if not t_evs:
            continue
        # Availability window
        avail_mode = str(t.get("availabilityMode") or "strict")
        if avail_mode != "ignored":
            bad_slots = []
            win = avail_windows[tid]
            for ev in t_evs:
                for p in range(int(ev["period"]), int(ev["period"]) + int(ev.get("periodCount", 1))):
                    if (int(ev["day"]), p) not in win:
                        bad_slots.append((int(ev["day"]), p, str(ev.get("key", ""))))
            if bad_slots:
                reason = f"{tname} is scheduled outside availability at {DAY_NAMES.get(bad_slots[0][0], bad_slots[0][0])} Period {bad_slots[0][1]}."
                if avail_mode == "strict":
                    hard.append({"code": "availability_window", "label": f"Availability for {tname}", "message": reason, "teacherId": tid, "taskKeys": [b[2] for b in bad_slots]})
                else:
                    preferred_broken.append({"code": "availability_window", "label": f"Availability for {tname}", "teacherId": tid, "reason": reason})

        # Weekly & daily limits
        total_p = sum(int(ev.get("periodCount", 1)) for ev in t_evs)
        if total_p > int(t.get("maxPerWeek", 60)):
            hard.append({"code": "max_per_week", "label": f"Weekly period limit for {tname}", "message": f"{tname} has {total_p} periods/week, exceeding max {t.get('maxPerWeek')}.", "teacherId": tid, "taskKeys": []})
        for d in range(1, 7):
            dp = sum(int(ev.get("periodCount", 1)) for ev in teacher_daily[(tid, d)])
            if dp > int(t.get("maxPerDay", 12)):
                hard.append({"code": "max_per_day", "label": f"Daily period limit for {tname}", "message": f"{tname} has {dp} periods on {DAY_NAMES.get(d, d)}, exceeding max {t.get('maxPerDay')}.", "teacherId": tid, "taskKeys": []})

        # First-hour cap
        f_rule = t.get("firstHourRule")
        published_first = sum(1 for bt, _, bp in blocked_teachers if bt == tid and bp == 1)
        limit = int(t.get("firstPeriodLimit", 6)) if t.get("firstPeriodLimit") is not None else 6
        if f_rule or "firstPeriodLimit" in t:
            f_mode = str((f_rule or {}).get("mode", "strict"))
            if f_mode != "ignored":
                first_evs = [ev for ev in t_evs if int(ev.get("period", 0)) == 1 and str(ev.get("type", "theory")) == "theory"]
                effective_limit = max(0, limit - published_first)
                if len(first_evs) > effective_limit:
                    reason = f"{tname} has {len(first_evs)} first-hour classes (limit {effective_limit})."
                    if f_mode == "strict":
                        hard.append({"code": "first_hour_caps", "label": (f_rule or {}).get("label", f"First-hour limit for {tname}"), "message": reason, "teacherId": tid, "taskKeys": [str(e.get("key", "")) for e in first_evs]})
                    else:
                        preferred_broken.append({"code": "first_hour_caps", "label": (f_rule or {}).get("label", f"First-hour limit for {tname}"), "teacherId": tid, "reason": reason})
                elif f_mode == "strict":
                    strict_met.append({"code": "first_hour_caps", "label": (f_rule or {}).get("label", f"First-hour limit for {tname}"), "ok": True})

    # 6. Evaluate structured rules from ruleSnapshot.
    seen_rule_ids = set()
    for rule in payload.get("ruleSnapshot") or []:
        rid = str(rule.get("id") or rule.get("rule_code") or "")
        if rid in seen_rule_ids:
            continue
        seen_rule_ids.add(rid)
        code = str(rule.get("evaluator_key") or rule.get("rule_code") or "")
        mode = str(rule.get("mode") or "strict")
        if mode == "ignored" or code in ("no_teacher_clash", "no_room_clash", "weekly_periods_match", "lab_continuous", "cross_year_busy", "availability_window", "first_hour_caps", "elective_sync"):
            continue
        params = rule.get("params") or {}
        scope_ref = str(rule.get("scope_ref") or "")
        title = str(rule.get("title") or code)
        violation_msg: str | None = None
        violation_meta: dict[str, Any] = {}

        if code == "never_first_hour" and scope_ref:
            hits = [ev for ev in events if scope_ref in [str(x) for x in (ev.get("teacherIds") or []) + (ev.get("secondPersonIds") or [])] and int(ev.get("period", 0)) == 1]
            if hits:
                violation_msg = f"{teachers.get(scope_ref, {}).get('name', scope_ref)} is assigned at Period 1 on {DAY_NAMES.get(int(hits[0]['day']), hits[0]['day'])}."
        elif code == "avoid_slot" and scope_ref:
            d, p = int(params.get("day", 0)), int(params.get("period", 0))
            hits = [ev for ev in events if scope_ref in [str(x) for x in (ev.get("teacherIds") or []) + (ev.get("secondPersonIds") or [])] and int(ev.get("day", 0)) == d and int(ev.get("period", 0)) <= p < int(ev.get("period", 0)) + int(ev.get("periodCount", 1))]
            if hits:
                violation_msg = f"{teachers.get(scope_ref, {}).get('name', scope_ref)} is booked at avoided slot {DAY_NAMES.get(d, d)} Period {p}."
        elif code == "finish_by" and scope_ref:
            last_p = int(params.get("last_period", 6)) if str(params.get("last_period", "")).isdigit() else 6
            ext_days = int(params.get("extended_days", 0))
            late_days = {int(ev["day"]) for ev in events if scope_ref in [str(x) for x in (ev.get("teacherIds") or []) + (ev.get("secondPersonIds") or [])] and int(ev["period"]) + int(ev.get("periodCount", 1)) - 1 > last_p}
            if len(late_days) > ext_days:
                violation_msg = f"{teachers.get(scope_ref, {}).get('name', scope_ref)} finishes after Period {last_p} on {len(late_days)} day(s) (allowed {ext_days})."
        elif code == "one_lab_per_day":
            t_scope = [scope_ref] if scope_ref else list(teachers.keys())
            for tid in t_scope:
                over = [d for d in range(1, 7) if len(teacher_labs_day[(tid, d)]) > int(params.get("max", 1))]
                if over:
                    violation_msg = f"{teachers.get(tid, {}).get('name', tid)} has multiple labs on {DAY_NAMES.get(over[0], over[0])}."
                    break
        elif code == "max_morning_labs" and scope_ref:
            morning_count = sum(1 for ev in events if ev.get("type") == "lab" and scope_ref in [str(x) for x in (ev.get("teacherIds") or []) + (ev.get("secondPersonIds") or [])] and int(ev.get("period", 0)) == 1)
            if morning_count > int(params.get("max", 6)):
                violation_msg = f"{teachers.get(scope_ref, {}).get('name', scope_ref)} has {morning_count} morning labs (max {params.get('max')})."
        elif code == "max_periods_per_day":
            mx = int(params.get("max", 6))
            t_scope = [scope_ref] if scope_ref and scope_ref in teachers else list(teachers.keys())
            for tid in t_scope:
                for d in range(1, 7):
                    tot = sum(int(ev.get("periodCount", 1)) for ev in teacher_daily[(tid, d)])
                    if tot > mx:
                        violation_msg = f"{teachers.get(tid, {}).get('name', tid)} has {tot} periods on {DAY_NAMES.get(d, d)} (max {mx})."
                        break
                if violation_msg:
                    break
        elif code == "free_period_after_lab":
            rec_periods = max(0, int(params.get("periods", 1)))
            if rec_periods > 0:
                t_scope = [scope_ref] if scope_ref and scope_ref in teachers else list(teachers.keys())
                for tid in t_scope:
                    for d in range(1, 7):
                        evs_d = teacher_daily[(tid, d)]
                        labs_d = [e for e in evs_d if str(e.get("type", "")).lower() == "lab"]
                        for lb in labs_d:
                            lb_end = int(lb["period"]) + int(lb.get("periodCount", 3)) - 1
                            rec_end = lb_end + rec_periods
                            for ot in evs_d:
                                if ot.get("key") == lb.get("key"):
                                    continue
                                ot_s = int(ot["period"])
                                ot_e = ot_s + int(ot.get("periodCount", 1)) - 1
                                if ot_s <= rec_end and ot_e >= lb_end + 1:
                                    violation_msg = f"{teachers.get(tid, {}).get('name', tid)} has a class right after a lab on {DAY_NAMES.get(d, d)} Period {ot_s}."
                                    break
                            if violation_msg:
                                break
                        if violation_msg:
                            break
                    if violation_msg:
                        break
        elif code == "lab_start_slots" and params.get("starts"):
            for event in events:
                if str(event.get("type", "")).lower() != "lab":
                    continue
                sections = [classes.get(str(cid)) for cid in event.get("classIds", [])]
                sections = [section for section in sections if section]
                permitted = None
                for section in sections:
                    settings = section_settings(section, years)
                    segments = period_segments(settings, int(event.get("day", 0)))
                    configured = {
                        period for token in (params or {}).get("starts", [])
                        if (period := period_from_start_token(token, settings)) is not None
                    }
                    starts_for_section = set(allowed_start_slots(int(event.get("periodCount", 1)), segments, configured))
                    permitted = starts_for_section if permitted is None else permitted.intersection(starts_for_section)
                if permitted is not None and int(event.get("period", 0)) not in permitted:
                    section_names = ", ".join(str(section.get("name") or section.get("id")) for section in sections)
                    course_name = event.get("subjectName") or event.get("subjectCode") or key
                    reason = (
                        f"{course_name} in {section_names or 'the selected section'} "
                        f"({int(event.get('periodCount', 1))} periods) starts at P{event.get('period')}, "
                        f"outside the allowed lab starts for rule {title}. Change Allowed lab starts "
                        "in Rules and checks, or adjust lunch and break settings in Timetable Settings."
                    )
                    violation_msg = (
                        reason
                    )
                    task = task_by_key.get(key, {})
                    violation_meta = {
                        "ruleId": rid,
                        "ruleCode": code,
                        "ruleLabel": title,
                        "subjectName": event.get("subjectName") or task.get("subjectName"),
                        "subjectCode": event.get("subjectCode") or task.get("subjectCode"),
                        "sectionNames": [section.get("name") or section.get("id") for section in sections],
                        "reason": reason,
                        "settingLabel": "Allowed lab starts in Rules and checks, or lunch and break settings in Timetable Settings",
                        "taskKeys": [key]
                    }
                    break
        elif code == "max_sections_in_labs":
            mx = int(params.get("max", 100))
            max_p = max((int(c.get("periodsPerDay", 6)) for c in classes.values()), default=6)
            for d in range(1, 7):
                for p in range(1, max_p + 1):
                    cnt = sum(1 for e in events if str(e.get("type", "")).lower() == "lab" and int(e.get("day", 0)) == d and int(e.get("period", 0)) <= p < int(e.get("period", 0)) + int(e.get("periodCount", 1)))
                    if cnt > mx:
                        violation_msg = f"{cnt} sections are in labs at once on {DAY_NAMES.get(d, d)} Period {p} (max {mx})."
                        break
                if violation_msg:
                    break
        elif code == "no_back_to_back":
            t_scope = [scope_ref] if scope_ref else list(teachers.keys())
            days_allowed = int(params.get("days_allowed", 0))
            for tid in t_scope:
                b2b_days = 0
                for d in range(1, 7):
                    ps = sorted(p for ev in teacher_daily[(tid, d)] for p in range(int(ev["period"]), int(ev["period"]) + int(ev.get("periodCount", 1))))
                    if any(ps[i + 1] - ps[i] == 1 for i in range(len(ps) - 1)):
                        b2b_days += 1
                if b2b_days > days_allowed:
                    violation_msg = f"{teachers.get(tid, {}).get('name', tid)} has back-to-back classes on {b2b_days} day(s)."
                    break
        elif code == "subject_once_per_day":
            by_sec_sub_day: dict[tuple[str, str, int], int] = defaultdict(int)
            for ev in events:
                if ev.get("type") in ("lab", "continuous"):
                    continue
                for cid in ev.get("classIds") or []:
                    by_sec_sub_day[(str(cid), str(ev.get("subjectId") or ev.get("subjectName") or ev.get("key")), int(ev["day"]))] += 1
            rep = next(((k, c) for k, c in by_sec_sub_day.items() if c > 1), None)
            if rep:
                violation_msg = f"Subject repeated {rep[1]} times on {DAY_NAMES.get(rep[0][2], rep[0][2])} in {classes.get(rep[0][0], {}).get('name', rep[0][0])}."
        elif code == "elective_then_lab_forbidden":
            t_ids = [str(x) for x in (params.get("teacher_ids") or ([scope_ref] if scope_ref else []))]
            for tid in t_ids:
                for d in range(1, 7):
                    evs_d = teacher_daily[(tid, d)]
                    elect_ends = {int(e["period"]) + int(e.get("periodCount", 1)) - 1 for e in evs_d if e.get("type") == "elective"}
                    lab_starts = {int(e["period"]) for e in evs_d if e.get("type") == "lab"}
                    if any(s - 1 in elect_ends for s in lab_starts):
                        violation_msg = f"{teachers.get(tid, {}).get('name', tid)} has an elective right before a lab on {DAY_NAMES.get(d, d)}."
                        break
                if violation_msg:
                    break
        elif code == "avoid_gaps":
            t_scope = [scope_ref] if scope_ref else list(teachers.keys())
            for tid in t_scope:
                for d in range(1, 7):
                    ps = sorted(p for ev in teacher_daily[(tid, d)] for p in range(int(ev["period"]), int(ev["period"]) + int(ev.get("periodCount", 1))))
                    if len(ps) >= 2 and (ps[-1] - ps[0] + 1) > len(ps):
                        violation_msg = f"{teachers.get(tid, {}).get('name', tid)} has schedule gaps on {DAY_NAMES.get(d, d)}."
                        break
                if violation_msg:
                    break

        if violation_msg:
            if mode == "strict" or code == "lab_start_slots":
                hard.append({**violation_meta, "ruleId": rid, "code": code, "label": title, "message": violation_msg, "taskKeys": violation_meta.get("taskKeys", [])})
            else:
                preferred_broken.append({"ruleId": rid, "code": code, "label": title, "reason": violation_msg})
        else:
            if mode == "strict":
                strict_met.append({"ruleId": rid, "code": code, "label": title, "ok": True})
            else:
                preferred_met.append({"ruleId": rid, "code": code, "label": title, "ok": True})

    # Always-enforced summary items if zero hard violations for core invariants
    if not any(v.get("code") == "no_teacher_clash" for v in hard):
        strict_met.append({"code": "no_teacher_clash", "label": "No teacher clashes", "ok": True})
    if not any(v.get("code") == "no_room_clash" for v in hard):
        strict_met.append({"code": "no_room_clash", "label": "No room clashes", "ok": True})
    if room_eval["enforced"] and not any(v.get("code") == "room_count_rule" for v in hard):
        strict_met.append({"code": "room_count_rule", "label": f"Room count limit ({room_eval['planLabel']})", "ok": True})

    return {
        "ok": len(hard) == 0,
        "hardViolations": hard,
        "strictMet": strict_met,
        "preferredMet": preferred_met,
        "preferredBroken": preferred_broken,
        "roomCount": room_eval,
    }


def simulate_and_check_move(
    payload: dict[str, Any],
    current_events: list[dict[str, Any]],
    task_key: str,
    target_day: int,
    target_period: int,
    *,
    swap_if_occupied: bool = True,
    room_assignments: dict[str, Any] | None = None,
) -> dict[str, Any]:
    events = deepcopy(current_events)
    moving = next((ev for ev in events if str(ev.get("key")) == str(task_key)), None)
    if not moving:
        return {
            "allowed": False,
            "brokenRule": {"code": "not_found", "label": "Task not found", "message": "The selected timetable cell was not found in this draft."},
            "warnings": [],
            "events": current_events,
        }

    old_day, old_period = int(moving["day"]), int(moving["period"])
    moving_len = max(1, int(moving.get("periodCount", 1)))
    if old_day == target_day and old_period == target_period:
        report = check_schedule(payload, events, room_assignments=room_assignments)
        return {
            "allowed": report["ok"],
            "brokenRule": report["hardViolations"][0] if report["hardViolations"] else None,
            "warnings": report["preferredBroken"],
            "ruleReport": report,
            "swappedWith": [],
            "events": events,
        }

    moving_cids = set(str(c) for c in (moving.get("classIds") or []))
    target_range = set(range(target_period, target_period + moving_len))
    occupying = [
        ev for ev in events
        if ev is not moving
        and int(ev.get("day", 0)) == target_day
        and bool(moving_cids & set(str(c) for c in (ev.get("classIds") or [])))
        and bool(target_range & set(range(int(ev.get("period", 0)), int(ev.get("period", 0)) + max(1, int(ev.get("periodCount", 1))))))
    ]

    swapped_keys: list[str] = []
    if occupying:
        if not swap_if_occupied:
            return {
                "allowed": False,
                "brokenRule": {"code": "no_section_clash", "label": "Target period occupied", "message": f"Period {target_period} is already occupied by {occupying[0].get('subjectName') or occupying[0].get('key')}."},
                "warnings": [],
                "events": current_events,
            }
        # Support clean swap when lengths match or all occupying items fit into old window cleanly.
        total_occ_len = sum(max(1, int(ev.get("periodCount", 1))) for ev in occupying)
        if len(occupying) == 1 and int(occupying[0].get("periodCount", 1)) == moving_len and set(str(c) for c in occupying[0].get("classIds", [])) == moving_cids:
            occupying[0]["day"] = old_day
            occupying[0]["period"] = old_period
            swapped_keys.append(str(occupying[0].get("key")))
        elif moving_len == total_occ_len and all(set(str(c) for c in ev.get("classIds", [])) == moving_cids for ev in occupying):
            cursor = old_period
            for ev in sorted(occupying, key=lambda item: int(item.get("period", 0))):
                ev["day"] = old_day
                ev["period"] = cursor
                cursor += max(1, int(ev.get("periodCount", 1)))
                swapped_keys.append(str(ev.get("key")))
        else:
            return {
                "allowed": False,
                "brokenRule": {
                    "code": "incompatible_swap",
                    "label": "Incompatible block swap",
                    "message": f"Cannot swap {moving.get('subjectName') or task_key} ({moving_len} period(s)) with {occupying[0].get('subjectName') or occupying[0].get('key')} ({occupying[0].get('periodCount', 1)} period(s)).",
                },
                "warnings": [],
                "events": current_events,
            }

    moving["day"] = target_day
    moving["period"] = target_period
    report = check_schedule(payload, events, room_assignments=room_assignments)
    if not report["ok"]:
        return {
            "allowed": False,
            "brokenRule": report["hardViolations"][0],
            "hardViolations": report["hardViolations"],
            "warnings": report["preferredBroken"],
            "ruleReport": report,
            "swappedWith": swapped_keys,
            "events": current_events,
        }
    return {
        "allowed": True,
        "brokenRule": None,
        "hardViolations": [],
        "warnings": report["preferredBroken"],
        "ruleReport": report,
        "swappedWith": swapped_keys,
        "events": events,
    }
