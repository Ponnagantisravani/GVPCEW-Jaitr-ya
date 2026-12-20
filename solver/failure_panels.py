"""Per-row panel data and fast (<2s) single-row feasibility check for failed timetable runs."""
from __future__ import annotations

import copy
import time
from collections import defaultdict
from typing import Any

from ortools.sat.python import cp_model

from block_slots import allowed_start_slots, period_segments, section_settings
from room_count import is_classroom, needs_classroom

DAY_SHORT = {1: "Mon", 2: "Tue", 3: "Wed", 4: "Thu", 5: "Fri", 6: "Sat", 7: "Sun"}


def _day_label(day: int) -> str:
    return DAY_SHORT.get(int(day), f"Day {day}")


def _slot_label(day: int, start: int, end: int) -> str:
    if end > start:
        return f"{_day_label(day)} P{start} – P{end}"
    return f"{_day_label(day)} P{start}"


def _short_slot_label(day: int, start: int) -> str:
    return f"{_day_label(day)} P{start}"


def _teacher_window_map(payload: dict[str, Any], classes_by_id: dict[str, dict[str, Any]]) -> dict[str, set[tuple[int, int]]]:
    years = payload.get("years") or []
    max_period = max((int(c.get("periodsPerDay", 6)) for c in classes_by_id.values()), default=6)
    lunch_after = min((int(c.get("lunchAfter", 3) or 3) for c in classes_by_id.values()), default=3)
    out: dict[str, set[tuple[int, int]]] = {}
    for teacher in payload.get("teachers") or []:
        tid = str(teacher.get("id"))
        raw = teacher.get("availableSlots")
        if raw is not None:
            out[tid] = {(int(x[0]), int(x[1])) for x in raw if len(x) == 2}
            continue
        days = [int(d) for d in (teacher.get("days") or [1, 2, 3, 4, 5, 6])]
        preset = str(teacher.get("preset") or "any")
        unavail = {(int(x[0]), int(x[1])) for x in (teacher.get("unavailableSlots") or []) if len(x) == 2}
        slots: set[tuple[int, int]] = set()
        for d in days:
            for p in range(1, max_period + 1):
                if preset == "mornings" and p > lunch_after:
                    continue
                if preset == "afternoons" and p <= lunch_after:
                    continue
                if (d, p) not in unavail:
                    slots.add((d, p))
        out[tid] = slots
    return out


def _occupancy_from_events_and_blocks(
    payload: dict[str, Any],
    events: list[dict[str, Any]],
    classes_by_id: dict[str, dict[str, Any]],
    teachers_by_id: dict[str, dict[str, Any]],
) -> tuple[dict[tuple[str, int, int], list[dict[str, Any]]], dict[tuple[str, int, int], list[str]], dict[tuple[str, int, int], list[str]]]:
    """Return (teacher_busy, room_busy, section_busy) keyed by (id, day, period)."""
    teacher_busy: dict[tuple[str, int, int], list[dict[str, Any]]] = defaultdict(list)
    room_busy: dict[tuple[str, int, int], list[str]] = defaultdict(list)
    section_busy: dict[tuple[str, int, int], list[str]] = defaultdict(list)
    fixed_keys = {str(t.get("key")) for t in (payload.get("tasks") or []) if t.get("fixedDay") and t.get("fixedPeriod")}
    fixed_keys.update(str(fe.get("key")) for fe in (payload.get("fixedEvents") or []) if fe.get("key"))

    for b in payload.get("blockedSlots") or []:
        d, p = int(b.get("day", 0)), int(b.get("period", 0))
        if not d or not p:
            continue
        label = str(b.get("label") or b.get("reason") or "Published timetable")
        if b.get("teacherId"):
            teacher_busy[(str(b["teacherId"]), d, p)].append({"activity": label, "isHardFixed": True, "source": "blocked"})
        if b.get("roomId"):
            room_busy[(str(b["roomId"]), d, p)].append(label)
        if b.get("sectionId"):
            section_busy[(str(b["sectionId"]), d, p)].append(label)

    for ev in events or []:
        d = int(ev.get("day", 0))
        p0 = int(ev.get("period", 0))
        length = max(1, int(ev.get("periodCount", 1)))
        if not d or not p0:
            continue
        subj = str(ev.get("subjectName") or ev.get("subjectCode") or ev.get("key") or "Class")
        sec_names = [str(classes_by_id.get(str(cid), {}).get("name", cid)) for cid in (ev.get("classIds") or [])]
        activity = f"{', '.join(sec_names)} {subj}".strip()
        is_fixed = str(ev.get("key") or "") in fixed_keys
        ev_type = str(ev.get("type") or "theory").lower()
        is_block_or_fixed = is_fixed or ev_type in ("lab", "continuous", "elective")
        for p in range(p0, p0 + length):
            for tid in (ev.get("teacherIds") or []) + (ev.get("secondPersonIds") or []):
                teacher_busy[(str(tid), d, p)].append({"activity": activity, "isHardFixed": is_fixed, "source": "event", "taskKey": ev.get("key")})
            for rid in list(ev.get("labRoomIds") or []) + ([ev["roomId"]] if ev.get("roomId") else []):
                room_busy[(str(rid), d, p)].append(subj)
            if is_block_or_fixed:
                for cid in ev.get("classIds") or []:
                    section_busy[(str(cid), d, p)].append(subj)

    return teacher_busy, room_busy, section_busy


def _active_lab_start_rules(payload: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        rule for rule in (payload.get("ruleSnapshot") or [])
        if str(rule.get("evaluator_key") or rule.get("rule_code") or "") == "lab_start_slots"
        and str(rule.get("mode") or "strict") != "ignored"
        and str(rule.get("status") or "active") != "ignored"
        and (rule.get("params") or {}).get("starts")
    ]


def _task_grid_starts(
    payload: dict[str, Any],
    task: dict[str, Any],
    classes_by_id: dict[str, dict[str, Any]],
) -> tuple[list[int], int, dict[int, list[list[int]]], dict[int, set[int]], dict[int, set[int]]]:
    """Return (working_days, max_period, segments_by_day, legal_starts_by_day, allowed_starts_by_day)."""
    years = payload.get("years") or []
    task_sections = [classes_by_id[str(cid)] for cid in (task.get("classIds") or []) if str(cid) in classes_by_id]
    if not task_sections:
        task_sections = list(classes_by_id.values())[:1]
    if not task_sections:
        return [1, 2, 3, 4, 5, 6], 6, {}, {}, {}

    working_days = set(int(d) for d in (task_sections[0].get("days") or [1, 2, 3, 4, 5, 6]))
    for sec in task_sections[1:]:
        working_days.intersection_update(int(d) for d in (sec.get("days") or [1, 2, 3, 4, 5, 6]))
    days = sorted(working_days)
    max_period = min(int(sec.get("periodsPerDay") or 6) for sec in task_sections)
    length = max(1, int(task.get("periodCount") or 1))
    lab_rules = _active_lab_start_rules(payload) if str(task.get("type") or "").lower() == "lab" else []

    segments_by_day: dict[int, list[list[int]]] = {}
    legal_by_day: dict[int, set[int]] = {}
    allowed_by_day: dict[int, set[int]] = {}
    for d in days:
        legal: set[int] | None = None
        allowed: set[int] | None = None
        segs_first: list[list[int]] = []
        for idx, sec in enumerate(task_sections):
            settings = section_settings(sec, years)
            segs = period_segments(settings, d)
            if idx == 0:
                segs_first = segs
            sec_legal = set(allowed_start_slots(length, segs, None))
            sec_allowed = set(sec_legal)
            for rule in lab_rules:
                configured = (rule.get("params") or {}).get("starts") or []
                sec_allowed &= set(allowed_start_slots(length, segs, configured))
            legal = sec_legal if legal is None else (legal & sec_legal)
            allowed = sec_allowed if allowed is None else (allowed & sec_allowed)
        segments_by_day[d] = segs_first
        legal_by_day[d] = legal or set()
        allowed_by_day[d] = allowed or set()
    return days, max_period, segments_by_day, legal_by_day, allowed_by_day


def _teacher_load_map(payload: dict[str, Any]) -> dict[str, int]:
    loads: dict[str, int] = defaultdict(int)
    for task in payload.get("tasks") or []:
        length = max(1, int(task.get("periodCount") or 1))
        for tid in set(str(x) for x in (task.get("teacherIds") or []) + (task.get("secondPersonIds") or [])):
            loads[tid] += length
    return loads


def _room_groups_for_task(task: dict[str, Any]) -> list[list[str]]:
    if task.get("roomGroups"):
        return [[str(r) for r in grp if r] for grp in task["roomGroups"] if grp]
    if task.get("roomIds"):
        return [[str(r)] for r in task["roomIds"] if r]
    return []


def build_lab_panel_data(
    payload: dict[str, Any],
    task: dict[str, Any],
    events: list[dict[str, Any]],
    classes_by_id: dict[str, dict[str, Any]],
    teachers_by_id: dict[str, dict[str, Any]],
    rooms_by_id: dict[str, dict[str, Any]],
    windows: dict[str, set[tuple[int, int]]],
    teacher_busy: dict[tuple[str, int, int], list[dict[str, Any]]],
    room_busy: dict[tuple[str, int, int], list[str]],
    section_busy: dict[tuple[str, int, int], list[str]],
    teacher_loads: dict[str, int],
) -> dict[str, Any]:
    """Compute all 4 inline-fix panel options for a single unplaced lab block."""
    length = max(2, int(task.get("periodCount") or 3))
    days, max_period, segments_by_day, legal_by_day, allowed_by_day = _task_grid_starts(payload, task, classes_by_id)
    task_tids = [str(x) for x in (task.get("teacherIds") or [])]
    task_sids = [str(x) for x in (task.get("secondPersonIds") or [])]
    all_task_tids = list(dict.fromkeys(task_tids + task_sids))
    main_tid = task_tids[0] if task_tids else None
    asst_tid = task_tids[1] if len(task_tids) > 1 else (task_sids[0] if task_sids else None)
    class_ids = [str(cid) for cid in (task.get("classIds") or [])]
    sec_names = [str(classes_by_id.get(cid, {}).get("name", cid)) for cid in class_ids]
    assigned_groups = _room_groups_for_task(task)
    assigned_room_ids = list(dict.fromkeys(r for grp in assigned_groups for r in grp))
    assigned_room_set = set(assigned_room_ids)

    def _teacher_free_at(tid: str, d: int, s: int) -> tuple[bool, list[int], list[dict[str, Any]]]:
        busy_ps: list[int] = []
        details: list[dict[str, Any]] = []
        win = windows.get(tid, set())
        tname = str(teachers_by_id.get(tid, {}).get("name") or tid)
        for p in range(s, s + length):
            if (d, p) not in win:
                busy_ps.append(p)
                details.append({"teacherId": tid, "teacherName": tname, "period": p, "activity": "Unavailable in teacher schedule", "isHardFixed": False})
            elif teacher_busy.get((tid, d, p)):
                busy_ps.append(p)
                for item in teacher_busy[(tid, d, p)]:
                    details.append({"teacherId": tid, "teacherName": tname, "period": p, "activity": item["activity"], "isHardFixed": bool(item.get("isHardFixed"))})
        return (not busy_ps), busy_ps, details

    def _section_free_at(d: int, s: int) -> bool:
        return all(not section_busy.get((cid, d, p)) for cid in class_ids for p in range(s, s + length))

    def _room_free_at(rid: str, d: int, s: int) -> tuple[bool, list[str]]:
        used_by: list[str] = []
        for p in range(s, s + length):
            for subj in room_busy.get((rid, d, p), []):
                if subj not in used_by:
                    used_by.append(subj)
        return (not used_by), used_by

    def _any_assigned_group_free_at(d: int, s: int) -> bool:
        if not assigned_groups:
            return False
        return any(all(_room_free_at(rid, d, s)[0] for rid in grp) for grp in assigned_groups)

    all_allowed_starts = [(d, s) for d in days for s in sorted(allowed_by_day.get(d, set()))]
    all_legal_starts = [(d, s) for d in days for s in sorted(legal_by_day.get(d, set()))]
    starts_to_eval = all_allowed_starts or all_legal_starts

    # --- Option 3: Free teacher time (per-start grid boxes) ---
    start_options: list[dict[str, Any]] = []
    free_teacher_fits = 0
    for d, s in all_legal_starts:
        e = s + length - 1
        is_allowed = s in allowed_by_day.get(d, set())
        t_busy_periods: list[int] = []
        t_details: list[dict[str, Any]] = []
        for tid in all_task_tids:
            ok_t, bps, dets = _teacher_free_at(tid, d, s)
            if not ok_t:
                t_busy_periods.extend(bps)
                t_details.extend(dets)
        t_busy_periods = sorted(set(t_busy_periods))
        rooms_free = _any_assigned_group_free_at(d, s)
        sec_free = _section_free_at(d, s)
        hard_fixed = any(item.get("isHardFixed") for item in t_details)

        if not t_busy_periods and rooms_free and sec_free and is_allowed:
            status = "free"
            reason = "Free"
            can_free = True
        elif t_busy_periods and rooms_free and sec_free and is_allowed:
            status = "teacher_busy"
            reason = "Teacher busy " + ", ".join(f"P{p}" for p in t_busy_periods)
            can_free = True
            free_teacher_fits += 1
        elif not rooms_free:
            status = "rooms_in_use"
            reason = "Lab rooms in use" if assigned_groups else "No lab room assigned"
            can_free = False
        elif not sec_free:
            status = "section_busy"
            reason = "Section busy"
            can_free = False
        else:
            status = "teacher_busy" if t_busy_periods else "not_allowed"
            reason = ("Teacher busy " + ", ".join(f"P{p}" for p in t_busy_periods)) if t_busy_periods else "Blocked by allowed lab starts"
            can_free = False

        start_options.append({
            "day": d,
            "startPeriod": s,
            "endPeriod": e,
            "label": _slot_label(d, s, e),
            "shortLabel": _short_slot_label(d, s),
            "allowed": is_allowed,
            "crossesLunch": False,
            "status": status,
            "reason": reason,
            "busyPeriods": t_busy_periods,
            "teacherBusyDetails": t_details,
            "isHardFixed": hard_fixed,
            "canFreeToFit": can_free,
        })

    # --- Option 1: Add a lab room ---
    lab_rooms_pool = [r for r in (payload.get("rooms") or []) if r.get("active", True) and not is_classroom(r)]
    usable_rooms: list[dict[str, Any]] = []
    add_room_fits = 0
    for room in lab_rooms_pool:
        rid = str(room.get("id"))
        rname = str(room.get("name") or room.get("label") or rid)
        seats = room.get("capacity") or room.get("seats")
        rtype = str(room.get("subType") or room.get("roomType") or room.get("type") or "Lab")
        already = rid in assigned_room_set
        busy_starts_labels: list[str] = []
        used_by_names: list[str] = []
        fits_slot = None
        free_room_starts = 0
        for d, s in starts_to_eval:
            e = s + length - 1
            ok_r, used_by = _room_free_at(rid, d, s)
            if ok_r:
                free_room_starts += 1
                if not already and fits_slot is None and _section_free_at(d, s):
                    if all(_teacher_free_at(tid, d, s)[0] for tid in all_task_tids):
                        fits_slot = {"day": d, "startPeriod": s, "endPeriod": e, "label": _slot_label(d, s, e)}
            else:
                busy_starts_labels.append(_slot_label(d, s, e))
                for u in used_by:
                    if u not in used_by_names:
                        used_by_names.append(u)
        if already:
            status = "already_assigned"
            reason = "Already assigned to this lab"
            usable = False
        elif fits_slot is not None:
            status = "fits"
            if not busy_starts_labels:
                reason = "Free every period"
            elif len(busy_starts_labels) <= 2:
                reason = f"Free except {', '.join(busy_starts_labels)}"
            else:
                reason = f"Free on {free_room_starts} of {len(starts_to_eval)} starts"
            usable = True
            add_room_fits += 1
        else:
            status = "does_not_fit"
            if used_by_names:
                reason = f"In use by {', '.join(used_by_names[:2])} on all common starts"
            elif free_room_starts > 0:
                reason = "Room has free starts, but teachers have no common free start then"
            else:
                reason = "In use on all legal starts"
            usable = False
        usable_rooms.append({
            "id": rid,
            "name": rname,
            "seats": int(seats) if seats is not None else None,
            "type": rtype,
            "alreadyAssigned": already,
            "usable": usable,
            "status": status,
            "reason": reason,
            "freeStartCount": free_room_starts,
            "fitsStart": fits_slot,
        })
    usable_rooms.sort(key=lambda item: (0 if item["usable"] else (2 if item["alreadyAssigned"] else 1), -item["freeStartCount"], item["name"]))

    # --- Option 2: Change teacher ---
    main_candidates: list[dict[str, Any]] = []
    assistant_options: list[dict[str, Any]] = []
    change_teacher_fits = 0
    for teacher in payload.get("teachers") or []:
        tid = str(teacher.get("id"))
        tname = str(teacher.get("name") or teacher.get("fullName") or tid)
        used = int(teacher_loads.get(tid, 0))
        max_w = int(teacher.get("maxPerWeek") or 26)
        over_limit = (used + (0 if tid in all_task_tids else length)) > max_w or used > max_w
        assistant_options.append({
            "id": tid,
            "name": tname,
            "periodsUsed": used,
            "maxPerWeek": max_w,
            "overLimit": over_limit,
            "isCurrent": tid == asst_tid,
        })
        if tid == main_tid:
            continue
        other_tids = [x for x in all_task_tids if x != main_tid]
        free_starts_cnt = 0
        fits_slot = None
        for d, s in starts_to_eval:
            e = s + length - 1
            if _teacher_free_at(tid, d, s)[0]:
                free_starts_cnt += 1
                if not over_limit and fits_slot is None and _any_assigned_group_free_at(d, s) and _section_free_at(d, s):
                    if all(_teacher_free_at(ot, d, s)[0] for ot in other_tids):
                        fits_slot = {"day": d, "startPeriod": s, "endPeriod": e, "label": _slot_label(d, s, e)}
        usable = (not over_limit) and (fits_slot is not None)
        if usable:
            change_teacher_fits += 1
            reason = f"Free for {free_starts_cnt} start{'s' if free_starts_cnt != 1 else ''} · {used} of {max_w} periods used"
        elif over_limit:
            reason = f"{used} of {max_w} periods already"
        else:
            reason = f"Free for {free_starts_cnt} start{'s' if free_starts_cnt != 1 else ''} · no common slot with lab rooms"
        main_candidates.append({
            "id": tid,
            "name": tname,
            "periodsUsed": used,
            "maxPerWeek": max_w,
            "overLimit": over_limit,
            "freeStarts": free_starts_cnt,
            "fitsStart": fits_slot,
            "usable": usable,
            "status": "fits" if usable else ("over_limit" if over_limit else "no_slot"),
            "reason": reason,
        })
    main_candidates.sort(key=lambda item: (0 if item["usable"] else (2 if item["overLimit"] else 1), -item["freeStarts"], item["periodsUsed"], item["name"]))
    assistant_options.sort(key=lambda item: (0 if item["isCurrent"] else 1, item["overLimit"], item["name"]))

    # --- Option 4: More start periods ---
    allowed_chips: list[dict[str, Any]] = []
    other_chips: list[dict[str, Any]] = []
    more_starts_fits = 0
    for d in days:
        segs = segments_by_day.get(d, [])
        allowed_set = allowed_by_day.get(d, set())
        legal_set = legal_by_day.get(d, set())
        for p in range(1, max_period - length + 2):
            e = p + length - 1
            in_one_segment = any(p in seg and e in seg for seg in segs)
            chip_base = {
                "day": d,
                "startPeriod": p,
                "endPeriod": e,
                "label": _slot_label(d, p, e),
                "shortLabel": _short_slot_label(d, p),
            }
            if p in allowed_set:
                allowed_chips.append({**chip_base, "allowed": True, "crossesLunch": False})
            elif not in_one_segment:
                other_chips.append({**chip_base, "allowed": False, "crossesLunch": True, "usable": False, "status": "crosses_lunch", "reason": "crosses lunch"})
            else:
                t_ok = all(_teacher_free_at(tid, d, p)[0] for tid in all_task_tids)
                r_ok = _any_assigned_group_free_at(d, p)
                s_ok = _section_free_at(d, p)
                if t_ok and r_ok and s_ok:
                    more_starts_fits += 1
                    st, rsn = "fits", "fits"
                elif not t_ok:
                    st, rsn = "teacher_busy", "teacher busy"
                elif not r_ok:
                    st, rsn = "rooms_in_use", "rooms in use"
                else:
                    st, rsn = "section_busy", "section busy"
                other_chips.append({**chip_base, "allowed": False, "crossesLunch": False, "usable": True, "status": st, "reason": rsn})

    # Pick default option with the most "Fits" results
    option_scores = [
        ("add_lab_room", add_room_fits),
        ("change_teacher", change_teacher_fits),
        ("free_teacher_time", free_teacher_fits),
        ("more_start_periods", more_starts_fits),
    ]
    default_option = max(option_scores, key=lambda pair: pair[1])[0]

    current_teachers = []
    for idx, tid in enumerate(all_task_tids):
        t = teachers_by_id.get(tid, {})
        free_cnt = sum(1 for d, s in starts_to_eval if _teacher_free_at(tid, d, s)[0])
        current_teachers.append({
            "id": tid,
            "name": str(t.get("name") or t.get("fullName") or tid),
            "role": "main" if idx == 0 else "assistant",
            "freeStarts": free_cnt,
            "periodsUsed": int(teacher_loads.get(tid, 0)),
            "maxPerWeek": int(t.get("maxPerWeek") or 26),
        })

    return {
        "panelKind": "lab_block",
        "taskKey": str(task.get("key") or ""),
        "subjectName": str(task.get("subjectName") or task.get("subjectCode") or "Lab"),
        "subjectCode": str(task.get("subjectCode") or ""),
        "periodCount": length,
        "sections": sec_names,
        "classIds": class_ids,
        "gridSummary": {"days": days, "periodsPerDay": max_period, "totalLegalStarts": len(all_legal_starts)},
        "assignedRooms": [
            {"id": rid, "name": str(rooms_by_id.get(rid, {}).get("name") or rid)}
            for rid in assigned_room_ids
        ],
        "currentTeachers": current_teachers,
        "currentMainTeacher": current_teachers[0] if current_teachers else None,
        "currentAssistant": next((c for c in current_teachers if c["role"] == "assistant"), None),
        "defaultOption": default_option,
        "optionFitCounts": {k: v for k, v in option_scores},
        "usableRooms": usable_rooms,
        "candidateTeachers": {
            "mainCandidates": main_candidates,
            "assistantOptions": assistant_options,
        },
        "startOptions": start_options,
        "moreStartOptions": {
            "allowedStarts": allowed_chips,
            "otherStarts": other_chips,
        },
    }


def enrich_failure_with_panels(
    payload_dict: dict[str, Any],
    result: dict[str, Any],
) -> dict[str, Any]:
    """Attach panelData to dataProblems and build grouped decisionGroups for non-lab unplaced classes."""
    classes_by_id = {str(c.get("id")): c for c in (payload_dict.get("classes") or [])}
    teachers_by_id = {str(t.get("id")): t for t in (payload_dict.get("teachers") or [])}
    rooms_by_id = {str(r.get("id")): r for r in (payload_dict.get("rooms") or [])}
    tasks_by_key = {str(t.get("key")): t for t in (payload_dict.get("tasks") or [])}
    events = list(result.get("events") or [])
    not_placed = list(result.get("notPlaced") or [])
    windows = _teacher_window_map(payload_dict, classes_by_id)
    teacher_busy, room_busy, section_busy = _occupancy_from_events_and_blocks(payload_dict, events, classes_by_id, teachers_by_id)
    teacher_loads = _teacher_load_map(payload_dict)

    # 1. Enrich every genuinely blocked lab dataProblem row with full 4-option panelData.
    # If the whole run was infeasible with 0 placed events (e.g. room plan too small),
    # filter out healthy labs whose starts are all Free so they don't show as false lab errors.
    whole_model_infeasible = result.get("status") in ("infeasible", "timeout") and not events
    raw_data_problems = list(result.get("dataProblems") or [])
    data_problems = []
    lab_task_keys_handled: set[str] = set()
    for problem in raw_data_problems:
        tkey = str(problem.get("taskKey") or "")
        task = tasks_by_key.get(tkey)
        if task and str(task.get("type") or "").lower() == "lab":
            panel = build_lab_panel_data(
                payload_dict, task, events, classes_by_id, teachers_by_id, rooms_by_id,
                windows, teacher_busy, room_busy, section_busy, teacher_loads,
            )
            has_free_start = any(s.get("status") == "free" for s in (panel.get("startOptions") or []))
            if whole_model_infeasible and has_free_start:
                continue
            problem["problemKind"] = "lab_block"
            problem["affectedCount"] = max(1, int(problem.get("affectedCount") or 1))
            problem["blocksClasses"] = panel["sections"]
            problem["panelData"] = panel
            if "Blocked starts:" not in str(problem.get("message") or "") and panel.get("startOptions"):
                sample = [f"{s['label']} ({s['reason']})" for s in panel["startOptions"][:3]]
                more = f" (+{len(panel['startOptions']) - 3} more)" if len(panel["startOptions"]) > 3 else ""
                problem["message"] = f"{str(problem.get('message') or '').rstrip()} Blocked starts: {'; '.join(sample)}{more}."
            lab_task_keys_handled.add(tkey)
            data_problems.append(problem)
        elif whole_model_infeasible and str(problem.get("id") or "").startswith("schedule_capacity:"):
            # Don't dump 100+ healthy theory tasks when the whole model failed on a global rule/room plan
            continue
        else:
            data_problems.append(problem)

    # 2. Build grouped decision rows for non-lab unplaced tasks (so UI never shows "review data")
    non_lab_unplaced = [
        item for item in not_placed
        if str(item.get("key") or "") not in lab_task_keys_handled
        and str(tasks_by_key.get(str(item.get("key") or ""), {}).get("type") or "").lower() != "lab"
    ]

    decision_groups: list[dict[str, Any]] = []
    claimed_keys: set[str] = set()

    # 2a. Teacher over weekly limit
    for tid, teacher in teachers_by_id.items():
        used = int(teacher_loads.get(tid, 0))
        max_w = int(teacher.get("maxPerWeek") or 26)
        if used <= max_w:
            continue
        t_tasks = [t for t in (payload_dict.get("tasks") or []) if tid in {str(x) for x in (t.get("teacherIds") or []) + (t.get("secondPersonIds") or [])}]
        t_keys = {str(t.get("key")) for t in t_tasks}
        affected = [item for item in non_lab_unplaced if str(item.get("key")) in t_keys]
        if not affected and not (result.get("status") == "infeasible"):
            continue
        for item in affected:
            claimed_keys.add(str(item.get("key")))
        tname = str(teacher.get("name") or teacher.get("fullName") or tid)
        sec_set = sorted({str(classes_by_id.get(str(cid), {}).get("name", cid)) for t in t_tasks for cid in (t.get("classIds") or [])})
        movable_task = next((t for t in t_tasks if str(t.get("type") or "theory").lower() == "theory"), t_tasks[0] if t_tasks else None)
        move_candidates = []
        for other_id, other in teachers_by_id.items():
            if other_id == tid:
                continue
            o_used = int(teacher_loads.get(other_id, 0))
            o_max = int(other.get("maxPerWeek") or 26)
            if o_used + 1 <= o_max:
                move_candidates.append({
                    "teacherId": other_id,
                    "teacherName": str(other.get("name") or other.get("fullName") or other_id),
                    "periodsUsed": o_used,
                    "maxPerWeek": o_max,
                    "spareCapacity": o_max - o_used,
                    "taskKey": str(movable_task.get("key") or "") if movable_task else "",
                    "subjectName": str(movable_task.get("subjectName") or "") if movable_task else "",
                })
        move_candidates.sort(key=lambda c: (-c["spareCapacity"], c["teacherName"]))
        decision_groups.append({
            "id": f"teacher-overload:{tid}",
            "causeKind": "teacher_overload",
            "title": "Teacher over the limit",
            "detail": f"{tname} has {used} periods, the limit is {max_w}.",
            "teacherId": tid,
            "teacherName": tname,
            "periodsUsed": used,
            "maxPerWeek": max_w,
            "raiseLimitOptions": sorted({used, used + 1, used + 2}),
            "moveCandidates": move_candidates[:12],
            "affectedCount": max(len(affected), used - max_w),
            "sections": sec_set,
            "taskKeys": [str(item.get("key")) for item in affected],
        })

    # 2b. Strict rule causes (mirror conflictingRules into decision_groups so the UI can show Strict|Preferred|Ignored)
    for rule in result.get("conflictingRules") or []:
        rid = str(rule.get("id") or rule.get("ruleId") or "")
        if not rid or rid.startswith("teacher-load-"):
            continue
        p_pref = int(rule.get("placesIfPreferred") or 0)
        p_ign = int(rule.get("placesIfIgnored") or 0)
        decision_groups.append({
            "id": f"rule:{rid}",
            "causeKind": "strict_rule",
            "ruleId": rid,
            "title": str(rule.get("label") or rule.get("title") or rid),
            "detail": str(rule.get("message") or ""),
            "mode": str(rule.get("mode") or "strict"),
            "canIgnore": rule.get("canIgnore", True) is not False,
            "placesIfPreferred": p_pref,
            "placesIfIgnored": p_ign,
            "affectedCount": max(p_pref, p_ign),
            "sections": list(rule.get("blocksClasses") or rule.get("sections") or []),
            "suggested": bool(rule.get("suggested")),
        })

    # 2c. Elective room shortage — ONLY report when simultaneous aligned options truly exceed available classrooms!
    elective_unplaced = [
        item for item in non_lab_unplaced
        if str(item.get("key")) not in claimed_keys
        and (
            str(tasks_by_key.get(str(item.get("key")), {}).get("type") or "").lower() == "elective"
            or tasks_by_key.get(str(item.get("key")), {}).get("electiveBlockId")
        )
    ]
    room_candidates = [
        {
            "id": str(r.get("id")),
            "name": str(r.get("name") or r.get("label") or r.get("id")),
            "seats": int(r["capacity"]) if r.get("capacity") is not None else None,
            "active": r.get("active", True) is not False,
        }
        for r in (payload_dict.get("rooms") or [])
        if is_classroom(r)
    ]
    active_classroom_count = sum(1 for r in room_candidates if r.get("active", True))
    if elective_unplaced:
        aligned_counts: dict[str, int] = defaultdict(int)
        for item in elective_unplaced:
            t = tasks_by_key.get(str(item.get("key")), {})
            akey = str(t.get("alignmentKey") or t.get("electiveBlockId") or item.get("key"))
            aligned_counts[akey] += 1
        max_simul = max(aligned_counts.values(), default=0)
        if active_classroom_count > 0 and max_simul > active_classroom_count:
            el_names = sorted({str(item.get("subjectName") or tasks_by_key.get(str(item.get("key")), {}).get("electiveBlockName") or "Elective") for item in elective_unplaced})
            el_secs = sorted({s for item in elective_unplaced for s in (item.get("sectionNames") or [])})
            for item in elective_unplaced:
                claimed_keys.add(str(item.get("key")))
            decision_groups.append({
                "id": "elective-room-shortage",
                "causeKind": "room_shortage",
                "title": f"Classroom shortage for simultaneous elective options ({max_simul} options, {active_classroom_count} classrooms)",
                "detail": f"{', '.join(el_names[:4])} run at the same time and need {max_simul} rooms, but only {active_classroom_count} classroom(s) are assigned.",
                "roomCandidates": room_candidates,
                "canUseAllAssignedRooms": str(payload_dict.get("roomCountRule") or "all_assigned_rooms") != "all_assigned_rooms",
                "affectedCount": len(elective_unplaced),
                "sections": el_secs,
                "taskKeys": [str(item.get("key")) for item in elective_unplaced],
            })

    # 2d. Remaining room-capacity or schedule-capacity blocks grouped by bottleneck
    remaining_unplaced = [item for item in non_lab_unplaced if str(item.get("key")) not in claimed_keys]
    if remaining_unplaced:
        room_eval = result.get("roomCount") or {}
        if str(payload_dict.get("roomCountRule") or "all_assigned_rooms") != "all_assigned_rooms" or room_eval.get("ok") is False:
            secs = sorted({s for item in remaining_unplaced for s in (item.get("sectionNames") or [])})
            decision_groups.append({
                "id": "classroom-capacity-plan",
                "causeKind": "room_shortage",
                "title": f"Room plan ({room_eval.get('planLabel') or payload_dict.get('roomCountRule')}) leaves too few classrooms",
                "detail": str(room_eval.get("message") or "Use all assigned classrooms or add a classroom for this run."),
                "roomCandidates": room_candidates,
                "canUseAllAssignedRooms": str(payload_dict.get("roomCountRule") or "all_assigned_rooms") != "all_assigned_rooms",
                "affectedCount": len(remaining_unplaced),
                "sections": secs,
                "taskKeys": [str(item.get("key")) for item in remaining_unplaced],
            })
        elif not whole_model_infeasible:
            # Only group by teacher on partial placements (when the whole model failed with 0 events,
            # healthy teachers with plenty of slack are NOT the cause).
            by_teacher: dict[str, list[dict[str, Any]]] = defaultdict(list)
            for item in remaining_unplaced:
                tids = item.get("teacherIds") or tasks_by_key.get(str(item.get("key")), {}).get("teacherIds") or []
                by_teacher[str(tids[0]) if tids else "unassigned"].append(item)
            for tid, items in sorted(by_teacher.items(), key=lambda kv: -len(kv[1])):
                t = teachers_by_id.get(tid, {})
                tname = str(t.get("name") or t.get("fullName") or tid) if tid != "unassigned" else "Assigned classes"
                used = int(teacher_loads.get(tid, 0)) if tid != "unassigned" else 0
                max_w = int(t.get("maxPerWeek") or 26) if tid != "unassigned" else 26
                secs = sorted({s for item in items for s in (item.get("sectionNames") or [])})
                first_key = str(items[0].get("key") or "")
                move_candidates = [
                    {
                        "teacherId": oid,
                        "teacherName": str(o.get("name") or o.get("fullName") or oid),
                        "periodsUsed": int(teacher_loads.get(oid, 0)),
                        "maxPerWeek": int(o.get("maxPerWeek") or 26),
                        "spareCapacity": int(o.get("maxPerWeek") or 26) - int(teacher_loads.get(oid, 0)),
                        "taskKey": first_key,
                        "subjectName": str(items[0].get("subjectName") or ""),
                    }
                    for oid, o in teachers_by_id.items()
                    if oid != tid and int(teacher_loads.get(oid, 0)) + 1 <= int(o.get("maxPerWeek") or 26)
                ]
                move_candidates.sort(key=lambda c: (-c["spareCapacity"], c["teacherName"]))
                decision_groups.append({
                    "id": f"teacher-slot-conflict:{tid}",
                    "causeKind": "teacher_slot_conflict",
                    "title": f"No free slot for {tname}",
                    "detail": f"{tname} ({used} of {max_w} periods) has no common free slot in {', '.join(secs) or 'selected sections'}.",
                    "teacherId": tid if tid != "unassigned" else None,
                    "teacherName": tname,
                    "periodsUsed": used,
                    "maxPerWeek": max_w,
                    "raiseLimitOptions": sorted({max_w + 1, max_w + 2}),
                    "moveCandidates": move_candidates[:10],
                    "roomCandidates": room_candidates,
                    "affectedCount": len(items),
                    "sections": secs,
                    "taskKeys": [str(item.get("key")) for item in items],
                })

    result["dataProblems"] = data_problems
    result["decisionGroups"] = decision_groups
    return result


def check_row_fix(payload_dict: dict[str, Any], fix: dict[str, Any]) -> dict[str, Any]:
    """Run a fast (<2s) single-row feasibility check without running a full solve."""
    started = time.monotonic()
    kind = str(fix.get("kind") or "")
    task_key = str(fix.get("taskKey") or "")
    classes_by_id = {str(c.get("id")): c for c in (payload_dict.get("classes") or [])}
    teachers_by_id = {str(t.get("id")): t for t in (payload_dict.get("teachers") or [])}
    rooms_by_id = {str(r.get("id")): r for r in (payload_dict.get("rooms") or [])}
    tasks = list(payload_dict.get("tasks") or [])
    task = next((t for t in tasks if str(t.get("key")) == task_key), None)
    events = list(payload_dict.get("events") or payload_dict.get("placedEvents") or [])
    windows = _teacher_window_map(payload_dict, classes_by_id)
    teacher_busy, room_busy, section_busy = _occupancy_from_events_and_blocks(payload_dict, events, classes_by_id, teachers_by_id)
    teacher_loads = _teacher_load_map(payload_dict)

    def _elapsed() -> int:
        return int((time.monotonic() - started) * 1000)

    if kind in ("add_lab_room", "change_teacher", "free_teacher_time", "more_start_periods"):
        if not task:
            return {"fits": False, "fitSlot": None, "message": "Task not found", "explanation": f"No task matches key '{task_key}'.", "warning": None, "blocksPlaced": 0, "blocksTotal": 1, "elapsedMs": _elapsed()}
        subj = str(task.get("subjectName") or task.get("subjectCode") or "Lab")
        length = max(2, int(task.get("periodCount") or 3))
        days, max_period, segments_by_day, legal_by_day, allowed_by_day = _task_grid_starts(payload_dict, task, classes_by_id)
        class_ids = [str(cid) for cid in (task.get("classIds") or [])]
        task_tids = [str(x) for x in (task.get("teacherIds") or [])]
        task_sids = [str(x) for x in (task.get("secondPersonIds") or [])]
        assigned_groups = _room_groups_for_task(task)
        extra_room_id = str(fix.get("roomId") or "")
        new_teacher_id = str(fix.get("teacherId") or "")
        new_assistant_id = str(fix.get("assistantId") or "")
        freed_day = int(fix.get("day") or 0)
        freed_start = int(fix.get("startPeriod") or 0)
        extra_starts = [(int(s["day"]), int(s["startPeriod"])) for s in (fix.get("extraStarts") or []) if s.get("day") and s.get("startPeriod")]

        warning = None
        if kind == "add_lab_room":
            if not extra_room_id or extra_room_id not in rooms_by_id:
                return {"fits": False, "fitSlot": None, "message": "Pick a lab room", "explanation": "Select a lab room from the list.", "warning": None, "blocksPlaced": 0, "blocksTotal": 1, "elapsedMs": _elapsed()}
            assigned_groups = assigned_groups + [[extra_room_id]]
        elif kind == "change_teacher":
            if new_teacher_id:
                t_obj = teachers_by_id.get(new_teacher_id, {})
                used = int(teacher_loads.get(new_teacher_id, 0))
                max_w = int(t_obj.get("maxPerWeek") or 26)
                if used + (0 if new_teacher_id in task_tids else length) > max_w:
                    return {"fits": False, "fitSlot": None, "message": "Over the limit", "explanation": f"{t_obj.get('name', new_teacher_id)} already has {used} of {max_w} periods.", "warning": None, "blocksPlaced": 0, "blocksTotal": 1, "elapsedMs": _elapsed()}
                if task_tids:
                    task_tids[0] = new_teacher_id
                else:
                    task_tids = [new_teacher_id]
            if new_assistant_id:
                if len(task_tids) > 1:
                    task_tids[1] = new_assistant_id
                elif task_sids:
                    task_sids[0] = new_assistant_id
                else:
                    task_sids = [new_assistant_id]
        elif kind == "more_start_periods":
            for d, s in extra_starts:
                segs = segments_by_day.get(d, [])
                if not any(s in seg and (s + length - 1) in seg for seg in segs):
                    return {"fits": False, "fitSlot": None, "message": "Not enough yet", "explanation": f"{_slot_label(d, s, s + length - 1)} crosses the lunch break. A lab must stay inside one half of the day.", "warning": None, "blocksPlaced": 0, "blocksTotal": 1, "elapsedMs": _elapsed()}
                allowed_by_day.setdefault(d, set()).add(s)

        all_tids = list(dict.fromkeys(task_tids + task_sids))
        candidate_starts = [(d, s) for d in days for s in sorted(allowed_by_day.get(d, set()))]
        if kind == "free_teacher_time" and freed_day and freed_start:
            candidate_starts = [(freed_day, freed_start)]

        # Local CP-SAT single-row solve (capped at 2s)
        local_model = cp_model.CpModel()
        vars_by_slot: list[tuple[int, int, list[str], Any]] = []
        freed_activities: list[str] = []
        for d, s in candidate_starts:
            e = s + length - 1
            if not all(not section_busy.get((cid, d, p)) for cid in class_ids for p in range(s, e + 1)):
                continue
            ok_teachers = True
            for tid in all_tids:
                win = windows.get(tid, set())
                for p in range(s, e + 1):
                    busy_list = teacher_busy.get((tid, d, p), [])
                    is_busy = ((d, p) not in win) or bool(busy_list)
                    if is_busy:
                        if kind == "free_teacher_time" and d == freed_day and s == freed_start:
                            for item in busy_list:
                                if item.get("activity") and item["activity"] not in freed_activities:
                                    freed_activities.append(item["activity"])
                                if item.get("isHardFixed"):
                                    warning = f"Warning: freeing {_slot_label(d, s, e)} overlaps a hard-fixed class ({item['activity']}). Confirm before applying."
                        else:
                            ok_teachers = False
                            break
                if not ok_teachers:
                    break
            if not ok_teachers:
                continue
            for grp in assigned_groups:
                if all(not room_busy.get((rid, d, p)) for rid in grp for p in range(s, e + 1)):
                    v = local_model.NewBoolVar(f"slot_{d}_{s}_{'_'.join(grp)}")
                    vars_by_slot.append((d, s, grp, v))
                    break

        if vars_by_slot:
            local_model.Add(sum(v for _, _, _, v in vars_by_slot) == 1)
            local_solver = cp_model.CpSolver()
            local_solver.parameters.max_time_in_seconds = 2.0
            local_solver.parameters.num_search_workers = 1
            st = local_solver.Solve(local_model)
            if st in (cp_model.FEASIBLE, cp_model.OPTIMAL):
                d, s, grp, _ = next(row for row in vars_by_slot if local_solver.BooleanValue(row[3]))
                e = s + length - 1
                lbl = _slot_label(d, s, e)
                if kind == "add_lab_room":
                    rname = str(rooms_by_id.get(extra_room_id, {}).get("name") or extra_room_id)
                    expl = f"{rname} is added to {subj} for this run. Nothing else moves. 1 of 1 blocks placed."
                elif kind == "change_teacher":
                    new_name = str(teachers_by_id.get(new_teacher_id, {}).get("name") or new_teacher_id)
                    old_name = str(teachers_by_id.get(str((task.get("teacherIds") or [""])[0]), {}).get("name") or "current teacher")
                    expl = f"{new_name} teaches {subj} instead of {old_name} in this run. The HOD sheet is not changed. 1 of 1 blocks placed."
                elif kind == "free_teacher_time":
                    tname = str(teachers_by_id.get(all_tids[0], {}).get("name") or "Teacher") if all_tids else "Teacher"
                    was = f" (was taking {', '.join(freed_activities[:2])})" if freed_activities else ""
                    expl = f"{tname} is freed on {lbl}{was}. Nothing else moves. 1 of 1 blocks placed."
                else:
                    expl = f"Allowing extra starts places {subj} on {lbl}. 1 of 1 blocks placed."
                return {
                    "fits": True,
                    "fitSlot": {"day": d, "startPeriod": s, "endPeriod": e, "label": lbl},
                    "message": f"{subj} fits on {lbl}",
                    "explanation": expl,
                    "warning": warning,
                    "blocksPlaced": 1,
                    "blocksTotal": 1,
                    "elapsedMs": _elapsed(),
                }

        # Did not fit
        if kind == "more_start_periods":
            expl = f"These starts do not free a {length}-period slot for the teacher. A start must stay inside one half of the day. Try Free teacher time or Change teacher."
        elif kind == "free_teacher_time":
            expl = f"Lab rooms or the section are also in use on {_slot_label(freed_day, freed_start, freed_start + length - 1)}. Try another start or Add a lab room."
        elif kind == "add_lab_room":
            expl = f"Adding that room still leaves no start where the teachers and section are free."
        else:
            expl = f"No legal start is free for both the selected teacher and the assigned lab rooms."
        return {
            "fits": False,
            "fitSlot": None,
            "message": "Not enough yet",
            "explanation": expl,
            "warning": warning,
            "blocksPlaced": 0,
            "blocksTotal": 1,
            "elapsedMs": _elapsed(),
        }

    if kind == "raise_teacher_limit":
        tid = str(fix.get("teacherId") or "")
        new_limit = int(fix.get("newLimit") or 0)
        used = int(teacher_loads.get(tid, 0))
        tname = str(teachers_by_id.get(tid, {}).get("name") or tid)
        fits = new_limit >= used and new_limit > 0
        return {
            "fits": fits,
            "fitSlot": None,
            "message": f"{tname} fits with limit {new_limit}" if fits else "Still over the limit",
            "explanation": f"{tname} has {used} periods/week; raising the limit to {new_limit} clears the weekly-limit block." if fits else f"{tname} has {used} periods/week; limit {new_limit} is still below {used}.",
            "warning": None,
            "blocksPlaced": 1 if fits else 0,
            "blocksTotal": 1,
            "elapsedMs": _elapsed(),
        }

    if kind == "move_teacher_period":
        from_tid = str(fix.get("teacherId") or "")
        to_tid = str(fix.get("toTeacherId") or "")
        to_used = int(teacher_loads.get(to_tid, 0))
        to_max = int(teachers_by_id.get(to_tid, {}).get("maxPerWeek") or 26)
        to_name = str(teachers_by_id.get(to_tid, {}).get("name") or to_tid)
        from_name = str(teachers_by_id.get(from_tid, {}).get("name") or from_tid)
        fits = bool(to_tid) and (to_used + 1 <= to_max)
        return {
            "fits": fits,
            "fitSlot": None,
            "message": f"Move 1 period to {to_name} fits" if fits else "Target teacher is at their limit",
            "explanation": f"Moving 1 period from {from_name} to {to_name} ({to_used + 1}/{to_max} periods) keeps the HOD sheet unchanged." if fits else f"{to_name} already has {to_used} of {to_max} periods.",
            "warning": None,
            "blocksPlaced": 1 if fits else 0,
            "blocksTotal": 1,
            "elapsedMs": _elapsed(),
        }

    if kind == "add_classroom":
        rid = str(fix.get("roomId") or "")
        use_all = bool(fix.get("useAllAssignedRooms")) or rid == "all_assigned_rooms"
        if use_all:
            return {"fits": True, "fitSlot": None, "message": "Use all assigned rooms", "explanation": "All assigned classrooms will be available for this run.", "warning": None, "blocksPlaced": 1, "blocksTotal": 1, "elapsedMs": _elapsed()}
        rname = str(rooms_by_id.get(rid, {}).get("name") or rid)
        fits = bool(rid)
        return {"fits": fits, "fitSlot": None, "message": f"Add classroom {rname}" if fits else "Pick a classroom", "explanation": f"{rname} is added to the classroom pool for this run." if fits else "Select a classroom to add.", "warning": None, "blocksPlaced": 1 if fits else 0, "blocksTotal": 1, "elapsedMs": _elapsed()}

    return {"fits": False, "fitSlot": None, "message": "Unsupported fix type", "explanation": f"Unknown fix kind '{kind}'.", "warning": None, "blocksPlaced": 0, "blocksTotal": 1, "elapsedMs": _elapsed()}
