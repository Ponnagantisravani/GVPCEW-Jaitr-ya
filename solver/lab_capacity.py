"""Grid-driven capacity facts for the "Maximum sections in labs" rule.

Nothing here is hard-coded to a lab length, a lunch position or a day count:
segments come from the real period segments of the section grid, the lab
length from the lab tasks, and the limit from the rule's own ``max`` value.

The numbers are a sound UPPER bound on what the rule allows (assuming
electives use every spare period in non-lab/longer segments first), so
``ok == False`` guarantees the labs cannot fit under the current strict max.
"""
from __future__ import annotations

import math
from typing import Any

from block_slots import period_segments, section_settings


def lab_section_limit_facts(payload: dict[str, Any], max_sections: int) -> dict[str, Any] | None:
    classes = {str(c.get("id")): c for c in payload.get("classes", [])}
    tasks = payload.get("tasks", [])
    lab_tasks = [t for t in tasks if str(t.get("type", "")).lower() == "lab" and not t.get("electiveBlockId")]
    if not lab_tasks or not classes:
        return None
    mx = max(0, int(max_sections))
    lab_periods = sum(max(1, int(t.get("periodCount", 1) or 1)) for t in lab_tasks)
    min_len = min(max(1, int(t.get("periodCount", 1) or 1)) for t in lab_tasks)

    lab_class_ids = {str(cid) for t in lab_tasks for cid in t.get("classIds", []) if str(cid) in classes}
    best_all_segments: list[int] | None = None
    best_slot_count = -1
    for cid in lab_class_ids:
        section = classes[cid]
        settings = section_settings(section, payload.get("years") or [])
        all_segs = [
            len(segment)
            for day in section.get("days", [1, 2, 3, 4, 5, 6])
            for segment in period_segments(settings, int(day))
            if segment
        ]
        slot_count = sum(seg_len // min_len for seg_len in all_segs)
        if slot_count > best_slot_count:
            best_slot_count = slot_count
            best_all_segments = all_segs

    if not best_all_segments or best_slot_count <= 0:
        return None

    # Count lab-capable half-days (segments with length >= min_len) and total
    # non-overlapping lab block slots across the week, plus spare slack periods
    # that can absorb synchronized electives without reducing lab slots.
    lab_segments = [seg_len for seg_len in best_all_segments if seg_len >= min_len]
    short_segments = [seg_len for seg_len in best_all_segments if seg_len < min_len]
    total_lab_slots = sum(seg_len // min_len for seg_len in lab_segments)
    elective_slack = sum(short_segments) + sum(seg_len - (seg_len // min_len) * min_len for seg_len in lab_segments)

    # Synchronized electives that every section in this run attends at the same
    # time prevent ANY section from being in a lab during those periods.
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

    overflow_electives = max(0, elective_periods - elective_slack)
    slots_lost_to_electives = math.ceil(overflow_electives / min_len) if overflow_electives else 0
    slots_left = max(0, total_lab_slots - slots_lost_to_electives)
    max_lab_blocks = slots_left * mx
    capacity_periods = max_lab_blocks * min_len
    ok = len(lab_tasks) <= max_lab_blocks and lab_periods <= capacity_periods

    slot_noun = "half-days" if total_lab_slots == len(lab_segments) else "lab slots"
    message = (
        f"Maximum sections in labs is {mx} at a time. This run has {len(lab_tasks)} lab blocks "
        f"({lab_periods} lab periods), but only {slots_left} of {total_lab_slots} {slot_noun} are left after "
        f"{elective_periods} synchronized elective periods, allowing at most {max_lab_blocks} lab blocks "
        f"(max {mx} per slot)."
    )
    return {
        "ok": ok,
        "max": mx,
        "labBlocks": len(lab_tasks),
        "labPeriods": lab_periods,
        "labBlockLength": min_len,
        "halfDays": total_lab_slots,
        "halfDaysLeft": slots_left,
        "electivePeriods": elective_periods,
        "electiveSlack": elective_slack,
        "maxLabBlocksAllowed": max_lab_blocks,
        "capacityPeriods": capacity_periods,
        "message": message,
    }
