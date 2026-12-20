"""Fast, solver-free timetable input checks and plain-language summaries."""
from __future__ import annotations

import time
from collections import defaultdict
from typing import Any

from room_count import DAY_NAMES, evaluate_room_count
from block_slots import period_segments, section_settings, section_allowed_start_slots
from lab_capacity import lab_section_limit_facts


def _section_capacity(section: dict[str, Any]) -> int:
    days = {int(day) for day in section.get("days", [1, 2, 3, 4, 5, 6])}
    periods_per_day = max(0, int(section.get("periodsPerDay", 6)))
    excluded = set()
    for slot in section.get("excludedSlots", []):
        if isinstance(slot, dict):
            day, period = slot.get("day"), slot.get("period")
        elif isinstance(slot, (list, tuple)) and len(slot) == 2:
            day, period = slot
        else:
            continue
        try:
            day, period = int(day), int(period)
        except (TypeError, ValueError):
            continue
        if day in days and 1 <= period <= periods_per_day:
            excluded.add((day, period))
    return max(0, len(days) * periods_per_day - len(excluded))


def _active_lab_start_rules(payload: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        rule for rule in payload.get("ruleSnapshot", [])
        if str(rule.get("evaluator_key") or rule.get("rule_code") or rule.get("code") or "") == "lab_start_slots"
        and str(rule.get("mode") or "strict") != "ignored"
        and str(rule.get("status") or "active") != "ignored"
        and (rule.get("params") or {}).get("starts")
    ]


def _task_block_starts(
    payload: dict[str, Any], task: dict[str, Any], sections: list[dict[str, Any]], day: int
) -> set[int]:
    length = int(task.get("periodCount", 1) or 1)
    starts: set[int] | None = None
    for section in sections:
        current = set(section_allowed_start_slots(length, section, day, payload.get("years") or []))
        if str(task.get("type", "")).lower() == "lab":
            for rule in _active_lab_start_rules(payload):
                current.intersection_update(section_allowed_start_slots(
                    length, section, day, payload.get("years") or [], (rule.get("params") or {}).get("starts", [])
                ))
        starts = current if starts is None else starts.intersection(current)
    return starts or set()


def _block_start_issues(payload: dict[str, Any], classes: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    issues = []
    for task in payload.get("tasks", []):
        kind = str(task.get("type", "")).lower()
        length = int(task.get("periodCount", 1) or 1)
        if kind not in ("lab", "continuous") or length <= 1:
            continue
        sections = [classes.get(str(section_id)) for section_id in task.get("classIds", [])]
        sections = [section for section in sections if section]
        if not sections:
            continue
        days = set(int(day) for day in sections[0].get("days", [1, 2, 3, 4, 5, 6]))
        for section in sections[1:]:
            days.intersection_update(int(day) for day in section.get("days", [1, 2, 3, 4, 5, 6]))
        if any(_task_block_starts(payload, task, sections, day) for day in days):
            continue
        segment_lengths = {}
        for section in sections:
            settings = section_settings(section, payload.get("years") or [])
            lengths = sorted({len(segment) for day in days for segment in period_segments(settings, day)})
            segment_lengths[str(section.get("name") or section.get("id"))] = lengths
        lengths_text = "; ".join(f"{name}: {', '.join(map(str, values)) or 'none'}" for name, values in segment_lengths.items())
        all_lengths = [length for values in segment_lengths.values() for length in values]
        section_names = [str(section.get("name") or section.get("id")) for section in sections]
        rule_note = " Also review Allowed lab starts in Rules and checks." if kind == "lab" and _active_lab_start_rules(payload) else ""
        subject = str(task.get("subjectName") or task.get("subjectCode") or "Block")
        if not all_lengths or max(all_lengths) < length:
            reason = f"no single segment is long enough for its {length}-period block"
        elif rule_note:
            reason = f"no configured Allowed lab starts slot fits its {length}-period block"
        else:
            reason = f"no common working segment fits its {length}-period block"
        issues.append({
            "ok": False,
            "subjectName": subject,
            "sectionNames": section_names,
            "blockLength": length,
            "segmentLengths": segment_lengths,
            "message": (
                f"{subject} for Section{'s' if len(section_names) != 1 else ''} {', '.join(section_names)} "
                f"needs {length} consecutive periods, but {reason}. "
                f"Segment lengths: {lengths_text}. Change periods per day, lunch position, or excluded break slots "
                f"in the timetable grid settings.{rule_note}"
            ),
        })
    return issues


def _lab_start_capacity_issue(payload: dict[str, Any], classes: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
    lab_tasks = [
        task for task in payload.get("tasks", [])
        if str(task.get("type", "")).lower() == "lab" and not task.get("electiveBlockId")
    ]
    if not lab_tasks:
        return None
    start_rules = _active_lab_start_rules(payload)
    if not start_rules:
        return None
    lab_limit = min((int((rule.get("params") or {}).get("max", 100)) for rule in payload.get("ruleSnapshot", [])
                     if (rule.get("rule_code") or rule.get("code")) == "max_sections_in_labs"
                     and rule.get("mode", "strict") == "strict"), default=100)
    possible_day_starts: set[tuple[int, int]] = set()
    no_valid_start = []
    for task in lab_tasks:
        sections = [classes.get(str(section_id)) for section_id in task.get("classIds", [])]
        sections = [section for section in sections if section]
        if not sections:
            continue
        length = int(task.get("periodCount", 3) or 3)
        days = set(int(day) for day in sections[0].get("days", [1, 2, 3, 4, 5, 6]))
        for section in sections[1:]:
            days.intersection_update(int(day) for day in section.get("days", [1, 2, 3, 4, 5, 6]))
        for day in days:
            valid_starts = _task_block_starts(payload, task, sections, day)
            possible_day_starts.update((day, period) for period in valid_starts)
        if not any(_task_block_starts(payload, task, sections, day) for day in days):
            no_valid_start.append(str(task.get("subjectName") or task.get("subjectCode") or "Lab"))
    capacity = len(possible_day_starts) * max(0, lab_limit)
    if no_valid_start:
        return None  # Detailed lab/continuous segment errors are emitted by block-start pre-check.
    if len(lab_tasks) > capacity:
        allowed = sorted({period for _, period in possible_day_starts})
        return {
            "ok": False,
            "message": f"The current lab-start rules allow at most {capacity} lab blocks for this week, but {len(lab_tasks)} are assigned. Valid 1-based start periods include {', '.join(map(str, allowed))}. Review Allowed lab starts and Maximum sections in labs in Rules and checks.",
        }
    return None


def _lab_section_limit_warning(payload: dict[str, Any]) -> dict[str, Any] | None:
    strict_rules = [
        rule for rule in payload.get("ruleSnapshot", [])
        if str(rule.get("evaluator_key") or rule.get("rule_code") or rule.get("code") or "") == "max_sections_in_labs"
        and str(rule.get("mode") or "strict") == "strict"
        and str(rule.get("status") or "active") != "ignored"
    ]
    if not strict_rules:
        return None
    rule = min(strict_rules, key=lambda r: int((r.get("params") or {}).get("max", 100)))
    mx = int((rule.get("params") or {}).get("max", 100))
    facts = lab_section_limit_facts(payload, mx)
    if not facts or facts.get("ok"):
        return None
    title = str(rule.get("title") or "Maximum sections in labs")
    return {
        "ok": False,
        "warning": True,
        "ruleId": str(rule.get("id") or rule.get("rule_code") or "max_sections_in_labs"),
        "ruleCode": "max_sections_in_labs",
        "title": title,
        "numbers": {k: v for k, v in facts.items() if k != "message"},
        "message": f"{title}: {facts['message']} Raise the limit or switch this rule to Preferred in Rules and checks.",
    }


def precheck(payload: dict[str, Any]) -> dict[str, Any]:
    started = time.monotonic()
    classes = {str(row.get("id")): row for row in payload.get("classes", [])}
    rooms = list(payload.get("rooms", []))
    room_by_id = {str(r.get("id")): r for r in rooms}
    elective_totals: dict[str, dict[str, set[str]]] = defaultdict(lambda: defaultdict(set))
    counted_rows = defaultdict(list)
    excluded_total_rows = defaultdict(list)
    counted_task_keys = defaultdict(set)
    declared_elective_course_codes = {
        str(course.get("code") or "").strip().casefold()
        for block in payload.get("electiveBlocks", [])
        for course in block.get("courses", [])
        if course.get("code")
    }
    elective_labels = defaultdict(dict)
    non_counted_periods = defaultdict(int)
    subjects_without_teachers = []
    lab_setup_gaps = []
    lab_room_issues = []
    lab_start_issues = []
    teacher_load = defaultdict(int)
    first_hour_demand = defaultdict(int)
    teacher_rule_issues = []
    fixed_warnings = []
    electives = defaultdict(list)
    lab_demand_pools: dict[tuple[str, ...], dict[str, Any]] = {}

    for task in payload.get("tasks", []):
        sections = [str(value) for value in task.get("classIds", [])]
        count = max(1, int(task.get("periodCount", 1)))
        kind = str(task.get("type", "theory")).lower()
        teachers = [str(value) for value in task.get("teacherIds", [])]
        assistants = [str(value) for value in task.get("secondPersonOptions", [])]
        subject_label = str(task.get("subjectName") or task.get("subjectCode") or task.get("key") or "Subject")
        subject_code = str(task.get("subjectCode") or "").strip().casefold()
        source = str(task.get("source") or task.get("sourceKind") or "HOD sheet row")
        if kind == "lab":
            source = "lab block" if task.get("labBlockId") or task.get("alignmentKey") else "HOD sheet row (lab)"
        elif kind == "elective" or task.get("electiveBlockId") or subject_code in declared_elective_course_codes:
            source = "elective block" if task.get("electiveBlockId") or subject_code in declared_elective_course_codes else "legacy elective row"
        elif "soft skill" in subject_label.casefold() or kind in {"soft_skill", "softskills"}:
            source = "HOD sheet row (soft skills)"

        if not teachers and kind not in {"library", "counselling", "special"}:
            subjects_without_teachers.append({
                "taskKey": task.get("key"),
                "subject": subject_label,
                "sections": [classes.get(s, {}).get("name", s) for s in sections],
                "ok": False,
                "message": f"{subject_label} ({', '.join(classes.get(s, {}).get('name', s) for s in sections)}) has no teacher assigned in the HOD sheet.",
            })
        elif kind == "lab" and task.get("requiresAssistant") and not assistants and len(teachers) < 2:
            subjects_without_teachers.append({
                "taskKey": task.get("key"),
                "subject": subject_label,
                "sections": [classes.get(s, {}).get("name", s) for s in sections],
                "ok": False,
                "message": f"Lab {subject_label} needs a lab assistant assigned alongside the main faculty.",
            })

        for section in sections:
            if task.get("countsTowardTotal", True) is False:
                non_counted_periods[section] += count
                excluded_total_rows[section].append({"subject": subject_label, "type": kind, "periods": count, "source": "leftover / non-counting", "key": task.get("key"), "reason": "countsTowardTotal is false"})
            elif task.get("key") and str(task.get("key")) in counted_task_keys[section]:
                excluded_total_rows[section].append({"subject": subject_label, "type": kind, "periods": count, "source": "duplicate data", "key": task.get("key"), "reason": "this task key was already counted for this section"})
            elif task.get("key"):
                counted_task_keys[section].add(str(task.get("key")))
                if task.get("electiveBlockId") or subject_code in declared_elective_course_codes:
                    excluded_total_rows[section].append({"subject": subject_label, "type": kind, "periods": count, "source": "elective block option", "key": task.get("key"), "reason": "the block period value is counted once below"})
                elif kind == "elective" and (task.get("alignmentKey") or task.get("electiveGroup")):
                    group = str(task.get("electiveGroup") or task.get("alignmentKey"))
                    slot = str(task.get("alignmentKey") or task.get("key") or group)
                    elective_totals[section][group].update(f"{slot}:{offset}" for offset in range(count))
                    elective_labels[section][group] = str(task.get("electiveBlockName") or task.get("electiveBlockCode") or task.get("electiveGroup") or "Elective block")
                else:
                    category = "electives" if kind == "elective" else ("labs" if kind == "lab" else ("softSkills" if "soft skills" in subject_label.casefold() or kind in {"soft_skill", "softskills"} else "core"))
                    counted_rows[section].append({"subject": subject_label, "type": kind, "periods": count, "source": source, "category": category, "key": task.get("key")})
            elif task.get("electiveBlockId") or subject_code in declared_elective_course_codes:
                # A block's periods belong to the shared block, not each
                # course choice. The authoritative total is added once from
                # payload.electiveBlocks below; retain each course task for
                # teacher, alignment and room checks only. This applies to
                # lab/theory course options too, not just type=elective.
                excluded_total_rows[section].append({"subject": subject_label, "type": kind, "periods": count, "source": "elective block option", "key": task.get("key"), "reason": "the block period value is counted once below"})
            elif kind == "elective" and (task.get("alignmentKey") or task.get("electiveGroup")):
                group = str(task.get("electiveGroup") or task.get("alignmentKey"))
                slot = str(task.get("alignmentKey") or task.get("key") or group)
                elective_totals[section][group].update(f"{slot}:{offset}" for offset in range(count))
                elective_labels[section][group] = str(task.get("electiveBlockName") or task.get("electiveBlockCode") or task.get("electiveGroup") or "Elective block")
            else:
                category = "electives" if kind == "elective" else ("labs" if kind == "lab" else ("softSkills" if "soft skills" in subject_label.casefold() or kind in {"soft_skill", "softskills"} else "core"))
                counted_rows[section].append({"subject": subject_label, "type": kind, "periods": count, "source": source, "category": category, "key": task.get("key")})
        for teacher in teachers + (assistants if len(assistants) == 1 else []):
            teacher_load[teacher] += count
            if int(task.get("fixedPeriod") or 0) == 1:
                first_hour_demand[teacher] += 1

        if kind == "lab":
            room_ids = [str(x) for x in (task.get("roomIds") or [])]
            room_groups = task.get("roomGroups") or []
            if not room_ids and not room_groups:
                lab_setup_gaps.append({
                    "taskKey": task.get("key"),
                    "subject": subject_label,
                    "sections": [classes.get(s, {}).get("name", s) for s in sections],
                    "ok": False,
                    "message": f"Lab course {subject_label} has no lab room or pool configured in Lab setup.",
                })
            # Track demand per distinct alternative-group set (so main + backup pools share combined half-day capacity).
            eff_groups = [tuple(sorted(str(x) for x in grp)) for grp in (room_groups if room_groups else [[r] for r in room_ids]) if grp]
            if eff_groups:
                flat_rooms = tuple(sorted({rid for grp in eff_groups for rid in grp}))
                entry = lab_demand_pools.setdefault(flat_rooms, {"groups": set(), "demand": 0, "roomIds": flat_rooms})
                entry["demand"] += 1
                for grp in eff_groups:
                    entry["groups"].add(grp)
            for grp in (room_groups or [[r] for r in room_ids]):
                for rid in grp:
                    rinfo = room_by_id.get(str(rid))
                    if rooms and not rinfo:
                        lab_room_issues.append({
                            "taskKey": task.get("key"),
                            "roomId": str(rid),
                            "ok": False,
                            "message": f"Lab room {rid} configured for {subject_label} does not exist or is inactive.",
                        })
                    elif rinfo and not rinfo.get("active", True):
                        lab_room_issues.append({
                            "taskKey": task.get("key"),
                            "roomId": str(rid),
                            "ok": False,
                            "message": f"Lab room {rinfo.get('name', rid)} used by {subject_label} is marked inactive.",
                        })
                    elif rinfo and task.get("batchSize") and rinfo.get("capacity") and int(task["batchSize"]) > int(rinfo["capacity"]):
                        lab_room_issues.append({
                            "taskKey": task.get("key"),
                            "roomId": str(rid),
                            "ok": False,
                            "message": f"Lab room {rinfo.get('name', rid)} holds {rinfo['capacity']}, too small for {subject_label} ({task['batchSize']} students).",
                        })

        if kind == "elective" or task.get("electiveBlockId"):
            electives[str(task.get("alignmentKey") or task.get("electiveGroup") or task.get("subjectCode") or task.get("key"))].append(task)

        for fixed in payload.get("fixedEvents", []):
            if str(fixed.get("key")) == str(task.get("fixedKey")):
                day, period = int(fixed.get("day", 0)), int(fixed.get("period", 0))
                for teacher in teachers:
                    availability = next((x for x in payload.get("teachers", []) if str(x.get("id")) == teacher), {})
                    slots = availability.get("availableSlots")
                    if slots is not None and [day, period] not in slots and (day, period) not in [tuple(x) for x in slots]:
                        fixed_warnings.append({
                            "taskKey": task.get("key"),
                            "teacherId": teacher,
                            "day": day,
                            "period": period,
                            "ok": availability.get("availabilityMode", "strict") != "strict",
                            "message": f"A fixed placement ({subject_label} at {DAY_NAMES.get(day, day)} P{period}) is outside {availability.get('name', teacher)}'s available times.",
                        })

    for lp in payload.get("labPrecheck", []):
        if lp.get("ok") is False or not lp.get("hasLab", True) or not (lp.get("sections") or [True]):
            lab_setup_gaps.append({
                "courseCode": lp.get("courseCode"),
                "subject": lp.get("subject") or lp.get("courseCode"),
                "ok": False,
                "message": lp.get("message") or f"Lab course {lp.get('courseCode')} is missing a lab room or assigned sections in Lab setup.",
            })

    for section_id, aligned_totals in elective_totals.items():
        for group, aligned_slots in aligned_totals.items():
            count = len(aligned_slots)
            counted_rows[section_id].append({"subject": elective_labels[section_id].get(group, "Elective block"), "type": "elective", "periods": count, "source": "legacy aligned elective rows", "category": "electives", "key": group})

    # Count every declared elective block once per participating section. The
    # individual course tasks above are alternatives for that same occupied
    # time, even though each choice needs its own teacher and room.
    counted_block_sections = set()
    for block in payload.get("electiveBlocks", []):
        count = max(0, int(block.get("periodsPerWeek") or 0))
        if not count:
            continue
        label = str(block.get("name") or block.get("code") or "Elective block")
        for section in block.get("sections") or []:
            section_id = str(section.get("id") or "")
            pair = (str(block.get("id") or block.get("code") or label), section_id)
            if section_id in classes and pair not in counted_block_sections:
                counted_block_sections.add(pair)
                counted_rows[section_id].append({"subject": label, "type": "elective", "periods": count, "source": "elective block", "category": "electives", "key": pair[0]})

    # Collapse per-section repeats (for example one unconfigured lab reported
    # once for A, B, C and D) into one actionable lab setup message.
    grouped_lab_gaps = {}
    for issue in lab_setup_gaps:
        key = (str(issue.get("subject") or issue.get("courseCode") or "Lab").strip().lower(), str(issue.get("message") or ""))
        if key not in grouped_lab_gaps:
            grouped_lab_gaps[key] = dict(issue, sections=list(issue.get("sections") or []))
        else:
            grouped_lab_gaps[key]["sections"] = sorted(set(grouped_lab_gaps[key]["sections"] + list(issue.get("sections") or [])))
    lab_setup_gaps = list(grouped_lab_gaps.values())
    for issue in lab_setup_gaps:
        if issue.get("sections"):
            issue["message"] = f"{issue.get('message', 'Lab setup is incomplete')} Sections: {', '.join(issue['sections'])}."

    section_totals = []
    for section_id, section in classes.items():
        rows = counted_rows[section_id]
        # The displayed ledger is the sole authority for the total and its
        # category breakdown; this prevents a stale parallel counter from
        # disagreeing with the expandable row list.
        total = sum(max(0, int(row.get("periods") or 0)) for row in rows)
        target_periods = max(0, _section_capacity(section) - non_counted_periods[section_id])
        subject_totals = defaultdict(int)
        category_totals = defaultdict(int)
        for row in rows:
            periods = max(0, int(row.get("periods") or 0))
            subject_totals[str(row.get("subject") or "Subject")] += periods
            category_totals[str(row.get("category") or "core")] += periods
        breakdown = ", ".join(f"{label}: {periods}" for label, periods in sorted(subject_totals.items()) if periods)
        core = category_totals["core"]
        labs = category_totals["labs"]
        soft_skills = category_totals["softSkills"]
        electives_count = category_totals["electives"]
        category_breakdown = f"core {core} + labs {labs} + soft skills {soft_skills} + electives {electives_count}"
        section_totals.append({
            "sectionId": section_id,
            "section": section.get("name", section_id),
            "periods": total,
            "target": target_periods,
            "delta": total - target_periods,
            "ok": total == target_periods,
            "breakdown": {"core": core, "labs": labs, "softSkills": soft_skills, "electives": electives_count},
            "countedRows": counted_rows[section_id],
            "excludedRows": excluded_total_rows[section_id],
            "message": (
                f"{section.get('name', section_id)} has {total} = {category_breakdown} of {target_periods} weekly periods."
                if total == target_periods
                else f"{section.get('name', section_id)} is {'over' if total > target_periods else 'short'} by {abs(total - target_periods)} period(s): has {total} = {category_breakdown}, grid needs {target_periods}. Assignment breakdown: {breakdown or 'none'}"
            ),
        })

    teacher_rows = []
    teacher_by_id = {str(row.get("id")): row for row in payload.get("teachers", [])}
    blocked_teachers = {(str(x.get("teacherId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.get("blockedSlots", []) if x.get("teacherId")}
    for teacher_id, load in teacher_load.items():
        teacher = teacher_by_id.get(teacher_id, {})
        tname = teacher.get("name", teacher_id)
        avail_mode = str(teacher.get("availabilityMode") or "strict")
        raw_slots = teacher.get("availableSlots")
        effective_avail = None
        if raw_slots is not None:
            avail_set = {tuple(map(int, x)) for x in raw_slots if len(x) == 2}
            effective_avail = len([s for s in avail_set if (teacher_id, s[0], s[1]) not in blocked_teachers])
        limit = teacher.get("maxPerWeek")
        first_limit = teacher.get("firstPeriodLimit")
        first_mode = str((teacher.get("firstHourRule") or {}).get("mode", "strict"))
        over_avail = effective_avail is not None and load > effective_avail and avail_mode == "strict"
        over_week = limit is not None and load > int(limit)
        over_first = first_limit is not None and first_hour_demand[teacher_id] > int(first_limit) and first_mode == "strict"
        row_ok = not (over_avail or over_week or over_first)
        if not row_ok:
            msg = (
                f"{tname} is assigned {load} periods/week, exceeding max {limit}." if over_week
                else f"{tname} is assigned {load} periods but has only {effective_avail} available slots." if over_avail
                else f"{tname} has {first_hour_demand[teacher_id]} fixed first-hour classes, exceeding limit {first_limit}."
            )
            teacher_rule_issues.append({"teacherId": teacher_id, "teacher": tname, "ok": False, "message": msg,
                                        "kind": "over_week" if over_week else ("over_avail" if over_avail else "over_first")})
        teacher_rows.append({
            "teacherId": teacher_id,
            "teacher": tname,
            "assignedPeriods": load,
            "availableSlots": effective_avail,
            "maxPerWeek": limit,
            "firstHourDemand": first_hour_demand[teacher_id],
            "firstHourLimit": first_limit,
            "ok": row_ok,
        })

    # Check strict teacher rules against fixed slots or empty windows
    for rule in payload.get("ruleSnapshot") or []:
        if str(rule.get("mode", "strict")) != "strict":
            continue
        code = str(rule.get("evaluator_key") or rule.get("rule_code") or "")
        tid = str(rule.get("scope_ref") or "")
        if not tid or tid not in teacher_by_id:
            continue
        tname = teacher_by_id[tid].get("name", tid)
        if code == "never_first_hour" and first_hour_demand[tid] > 0:
            teacher_rule_issues.append({
                "teacherId": tid, "teacher": tname, "ok": False,
                "message": f"{tname} has a fixed Period 1 assignment, conflicting with strict 'Avoid the first period' rule.",
            })
        elif code == "max_periods_per_day":
            mx = int((rule.get("params") or {}).get("max", 6))
            days_count = max(1, len({int(d) for c in classes.values() for d in c.get("days", [1, 2, 3, 4, 5, 6])}))
            if teacher_load[tid] > mx * days_count:
                teacher_rule_issues.append({
                    "teacherId": tid, "teacher": tname, "ok": False,
                    "message": f"{tname} has {teacher_load[tid]} periods/week, exceeding {mx}/day across {days_count} days.",
                })

    lab_rows = []
    days_cnt_max = max((len(c.get("days", [1, 2, 3, 4, 5, 6])) for c in classes.values()), default=6)
    hd_cap_default = days_cnt_max * 2
    for flat_rooms, info in sorted(lab_demand_pools.items()):
        # Each independent non-overlapping group adds hd_cap_default weekly block capacity
        used_r: set[str] = set()
        disjoint_groups = 0
        cap_sum = 0
        for grp in sorted(info["groups"], key=len):
            if not (set(grp) & used_r):
                used_r.update(grp)
                disjoint_groups += 1
                cap_sum += min(int(room_by_id.get(rid, {}).get("weeklyBlockCapacity", hd_cap_default)) for rid in grp)
        cap = max(hd_cap_default, cap_sum)
        demand = info["demand"]
        label = " / ".join(" + ".join(room_by_id.get(rid, {}).get("name", rid) for rid in grp) for grp in sorted(info["groups"]))
        lab_rows.append({
            "labId": ",".join(flat_rooms),
            "lab": label,
            "weeklyBlocksNeeded": demand,
            "weeklyBlockCapacity": cap,
            "ok": demand <= cap,
            "message": "" if demand <= cap else f"Lab pool ({label}) needs {demand} blocks/week across {disjoint_groups} venue(s), exceeding capacity {cap}.",
        })

    elective_rows = []
    for key, rows in electives.items():
        union = {str(value) for row in rows for value in row.get("classIds", [])}
        positions = {(int(row.get("fixedDay", 0)), int(row.get("fixedPeriod", 0))) for row in rows if row.get("fixedDay") and row.get("fixedPeriod")}
        period_counts = {int(row.get("periodCount", 1)) for row in rows}
        # Also verify every shared elective subject covers consistent weekly totals per group
        section_counts = defaultdict(int)
        for row in rows:
            for cid in row.get("classIds", []):
                section_counts[str(cid)] += int(row.get("periodCount", 1))
        consistent_counts = len(set(section_counts.values())) <= 1 if section_counts else True
        aligned = len(positions) <= 1 and consistent_counts and len(period_counts) <= 1
        elective_rows.append({
            "key": key,
            "sections": sorted(union),
            "aligned": aligned,
            "ok": aligned,
            "fixedPositions": sorted(positions),
            "message": "" if aligned else f"Elective {key} is inconsistent across sections ({', '.join(classes.get(c, {}).get('name', c) for c in sorted(union))}).",
        })

    room_eval = evaluate_room_count(payload)
    pending_hod = list(payload.get("pendingHodEntries") or [])

    elective_block_issues=[]
    teacher_block_use=defaultdict(list)
    for block in payload.get("electiveBlocks",[]):
        block_id=str(block.get("id") or block.get("code") or block.get("name") or "elective")
        courses=list(block.get("courses") or [])
        if not courses:
            elective_block_issues.append({"ok":False,"message":f"Elective block {block.get('name') or block.get('code') or block_id} has no courses."})
        elif len(courses)<2:
            elective_block_issues.append({"ok":False,"message":f"Elective block {block.get('name') or block.get('code') or block_id} needs at least two confirmed courses."})
        if int(block.get("periodsPerWeek") or 0)<=0:
            elective_block_issues.append({"ok":False,"message":f"Elective block {block.get('name') or block_id} needs a positive periods-per-week value."})
        for course in courses:
            course_name=course.get("name") or course.get("code") or "Unnamed course"
            if int(course.get("periodsPerWeek") or block.get("periodsPerWeek") or 0)!=int(block.get("periodsPerWeek") or 0):
                elective_block_issues.append({"ok":False,"message":f"Elective course {course_name} must match the block's periods per week."})
            course_teachers=set()
            offered_sections=set(str(name) for name in (course.get("offeredSections") or [row.get("name") for row in block.get("sections",[])]) if name)
            assignments=course.get("assignments") or {}
            for section_name in offered_sections:
                teacher_ids=assignments.get(section_name) or []
                if not teacher_ids:
                    elective_block_issues.append({"ok":False,"message":f"Elective course {course_name} has no teacher assigned for offered section {section_name}."})
            for section_name,teacher_ids in assignments.items():
                for teacher_id in teacher_ids or []:
                    course_teachers.add(str(teacher_id))
                    teacher_block_use[str(teacher_id)].append((block_id,str(course.get("id") or course.get("code") or course_name),bool(block.get("sameTimeForAllSections",True))))
            if not course.get("name") or not course.get("code"):
                elective_block_issues.append({"ok":False,"message":f"Elective block {block.get('name') or block_id} has a course missing its name or code."})
            if not course_teachers:
                elective_block_issues.append({"ok":False,"message":f"Elective course {course_name} has no teacher assigned in any section."})
        teacher_courses=defaultdict(set)
        for course in courses:
            course_id=str(course.get("id") or course.get("code") or course.get("name") or "course")
            for teacher_ids in (course.get("assignments") or {}).values():
                for teacher_id in teacher_ids or []:
                    teacher_courses[str(teacher_id)].add(course_id)
        for teacher_id,course_ids in teacher_courses.items():
            if len(course_ids)>1:
                name=teacher_by_id.get(teacher_id,{}).get("name",teacher_id)
                elective_block_issues.append({"ok":False,"message":f"{name} is assigned to more than one course in elective block {block.get('name') or block_id}."})
    for teacher_id,uses in teacher_block_use.items():
        simultaneous={block_id for block_id,course_id,same_time in uses if same_time}
        if len(simultaneous)>1:
            name=teacher_by_id.get(teacher_id,{}).get("name",teacher_id)
            elective_block_issues.append({"ok":False,"message":f"{name} is assigned to multiple elective blocks that must run at the same time."})
    lab_start_issue = _lab_start_capacity_issue(payload, classes)
    if lab_start_issue:
        lab_start_issues.append(lab_start_issue)
    lab_section_limit_warn = _lab_section_limit_warning(payload)
    lab_section_limit_warnings = [lab_section_limit_warn] if lab_section_limit_warn else []
    block_start_issues = _block_start_issues(payload, classes)
    for row in payload.get("legacyElectiveRows",[]):
        elective_block_issues.append({"ok":False,"warning":True,"message":f"Legacy elective {row.get('name') or row.get('code') or 'row'} is not in a block. Move it into an elective block in HOD Assignment Sheets."})

    checks = [
        {
            "code": "section_period_totals",
            "title": "Section weekly period totals",
            "severity": "error",
            "fixStep": "HOD Assignment Sheets",
            "fixLabel": "Fix in HOD Assignment Sheets",
            "ok": all(x["ok"] for x in section_totals),
            "items": section_totals,
        },
        {
            "code": "subject_teacher_assignments",
            "title": "Subject & teacher assignments",
            "severity": "error",
            "fixStep": "HOD Assignment Sheets",
            "fixLabel": "Assign teachers in HOD Sheet",
            "ok": not subjects_without_teachers,
            "items": subjects_without_teachers,
        },
        {
            "code": "lab_setup_coverage",
            "title": "Lab courses & sections in Lab setup",
            "severity": "error",
            "fixStep": "Rooms and Labs",
            "fixTab": "labs",
            "fixLabel": "Configure in Lab setup",
            "ok": not lab_setup_gaps,
            "items": lab_setup_gaps,
        },
        {
            "code": "lab_capacity",
            "title": "Lab rooms, pairs & capacity",
            "severity": "error",
            "fixStep": "Rooms and Labs",
            "fixTab": "labs",
            "fixLabel": "Fix lab rooms & pairs",
            "ok": all(x["ok"] for x in lab_rows) and not lab_room_issues,
            "items": [x for x in lab_rows if not x["ok"]] + lab_room_issues + [x for x in lab_rows if x["ok"]],
        },
        {
            "code": "block_start_fit",
            "title": "Labs and continuous blocks fit timetable segments",
            "severity": "error",
            "fixStep": "Generate Timetable",
            "fixLabel": "Review grid settings",
            "ok": not block_start_issues,
            "items": block_start_issues,
        },
        {
            "code": "lab_start_capacity",
            "title": "Lab start times fit the timetable grid",
            "severity": "error",
            "fixStep": "Rules and checks",
            "fixLabel": "Fix allowed lab starts",
            "ok": not lab_start_issues,
            "items": lab_start_issues,
        },
        {
            "code": "lab_section_limit",
            "title": "Maximum sections in labs",
            "severity": "warning",
            "fixStep": "Rules and checks",
            "fixLabel": "Adjust Maximum sections in labs",
            "ok": not lab_section_limit_warnings,
            "items": lab_section_limit_warnings,
        },
        {
            "code": "elective_alignment",
            "title": "Elective consistency across sections",
            "severity": "error",
            "fixStep": "HOD Assignment Sheets",
            "fixLabel": "Align electives in HOD Sheet",
            "ok": all(x["aligned"] for x in elective_rows),
            "items": elective_rows,
        },
        {
            "code":"elective_block_integrity",
            "title":"Elective blocks",
            "severity":"warning" if all(item.get("warning") for item in elective_block_issues) else "error",
            "fixStep":"HOD Assignment Sheets",
            "fixLabel":"Review elective blocks in HOD Assignment Sheets",
            "ok":not elective_block_issues,
            "items":elective_block_issues,
        },
        {
            "code": "room_count_rule",
            "title": f"Room count rule ({room_eval['planLabel']})",
            # A reduced room count is a configurable rule and is relaxed by
            # the solver. Only insufficient physical room inventory blocks.
            "severity": "error" if not room_eval.get("physicalOk", True) else "warning",
            "fixStep": "Rooms and Labs",
            "fixTab": "rooms",
            "fixLabel": "Adjust assigned rooms",
            "ok": room_eval.get("physicalOk", room_eval["ok"]),
            "summary": room_eval,
            "remedies": room_eval["remedies"],
            "items": [{"ok": room_eval.get("physicalOk", room_eval["ok"]), "message": room_eval["warning"] or room_eval["message"], "warning": room_eval.get("physicalOk", room_eval["ok"])}],
        },
        {
            "code": "teacher_load",
            "title": "Teacher limits & individual rules",
            "severity": "error",
            "fixStep": "Rules and checks",
            "fixLabel": "Review in Rules and checks",
            "ok": all(x["ok"] for x in teacher_rows) and not teacher_rule_issues,
            "items": teacher_rows if not teacher_rule_issues else teacher_rule_issues,
        },
        {
            "code": "hod_pending_entries",
            "title": "Pending HOD sheet entries",
            "severity": "error" if any(item.get("blocking", True) for item in pending_hod) else "warning",
            "fixStep": "HOD Assignment Sheets",
            "fixLabel": "Review HOD Assignment Sheets",
            "ok": not pending_hod,
            "items": pending_hod,
        },
        {
            "code": "fixed_teacher_availability",
            "title": "Fixed placement & availability notes",
            "severity": "warning",
            "fixStep": "Rules and checks",
            "fixLabel": "Adjust availability in Rules",
            "ok": not fixed_warnings,
            "items": fixed_warnings,
        },
    ]

    blockers = [
        item
        for check in checks
        if not check["ok"] and check.get("severity", "error") == "error"
        for item in (check.get("items") or [{"message": check["title"], "ok": False}])
        if isinstance(item, dict) and not item.get("ok", True)
    ]
    warnings = [
        item
        for check in checks
        if not check["ok"] and check.get("severity") == "warning"
        for item in (check.get("items") or [])
        if isinstance(item, dict) and not item.get("ok", True)
    ]

    blocking_ok = all(check["ok"] for check in checks if check.get("severity", "error") == "error")
    return {
        "ok": blocking_ok,
        "blockingCount": len(blockers),
        "warningCount": len(warnings),
        "roomCount": room_eval,
        "checks": checks,
        "blockers": blockers,
        "warnings": warnings,
        "elapsedMs": round((time.monotonic() - started) * 1000, 3),
    }
