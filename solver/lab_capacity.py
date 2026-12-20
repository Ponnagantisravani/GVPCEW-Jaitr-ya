"""Grid-driven capacity facts for the "Maximum sections in labs" rule.

Nothing here is hard-coded to a lab length, a lunch position or a day count:
half-days come from the real period segments of the section grid, the lab
length from the lab tasks, and the limit from the rule's own ``max`` value.

The numbers are an UPPER bound on what the rule allows (we assume electives are
packed into as few half-days as possible), so ``ok == False`` really means the
labs cannot fit, never a false alarm.
"""
from __future__ import annotations

import math
from typing import Any

from block_slots import period_segments, section_settings


def lab_section_limit_facts(payload: dict[str, Any], max_sections: int) -> dict[str, Any] | None:
    classes = {str(c.get("id")): c for c in payload.get("classes", [])}
    tasks = payload.get("tasks", [])
    lab_tasks = [t for t in tasks if str(t.get("type", "")).lower() == "lab"]
    if not lab_tasks or not classes:
        return None
    mx = max(0, int(max_sections))
    lab_periods = sum(max(1, int(t.get("periodCount", 1) or 1)) for t in lab_tasks)
    min_len = min(max(1, int(t.get("periodCount", 1) or 1)) for t in lab_tasks)

    lab_class_ids = {str(cid) for t in lab_tasks for cid in t.get("classIds", []) if str(cid) in classes}
    best: dict[str, Any] | None = None
    for cid in lab_class_ids:
        section = classes[cid]
        settings = section_settings(section, payload.get("years") or [])
        segments = []
        for day in section.get("days", [1, 2, 3, 4, 5, 6]):
            for segment in period_segments(settings, int(day)):
                if len(segment) >= min_len:
                    segments.append(len(segment))
        if best is None or len(segments) > len(best["segments"]):
            best = {"segments": segments}
    if best is None or not best["segments"]:
        return None
    segments = best["segments"]
    half_days = len(segments)
    longest = max(segments)

    # Electives that every section of this run attends at the same time take
    # whole half-days away from labs for all sections at once.
    all_ids = set(classes)
    blocks: dict[str, dict[str, Any]] = {}
    for task in tasks:
        block_id = task.get("electiveBlockId")
        if not block_id or str(task.get("type", "")).lower() == "lab":
            continue
        block = blocks.setdefault(str(block_id), {"classes": set(), "slots": {}})
        block["classes"].update(str(cid) for cid in task.get("classIds", []))
        slot = str(task.get("alignmentKey") or task.get("key"))
        block["slots"][slot] = max(block["slots"].get(slot, 0), max(1, int(task.get("periodCount", 1) or 1)))
    elective_periods = sum(sum(b["slots"].values()) for b in blocks.values() if b["classes"] >= all_ids)

    used_half_days = math.ceil(elective_periods / longest) if elective_periods else 0
    left = max(0, half_days - used_half_days)
    capacity_periods = left * longest * mx
    ok = lab_periods <= capacity_periods
    message = (
        f"Maximum sections in labs is {mx} at a time. This run has {len(lab_tasks)} lab blocks "
        f"({lab_periods} lab periods), but only {left} of {half_days} half-days are left after "
        f"{elective_periods} elective periods that all sections attend together, which allows at most "
        f"{capacity_periods} lab periods."
    )
    return {
        "ok": ok,
        "max": mx,
        "labBlocks": len(lab_tasks),
        "labPeriods": lab_periods,
        "halfDays": half_days,
        "halfDaysLeft": left,
        "electivePeriods": elective_periods,
        "halfDayLength": longest,
        "capacityPeriods": capacity_periods,
        "message": message,
    }
