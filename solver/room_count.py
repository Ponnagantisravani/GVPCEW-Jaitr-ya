from __future__ import annotations

from typing import Any

DAY_NAMES = {1: "Monday", 2: "Tuesday", 3: "Wednesday", 4: "Thursday", 5: "Friday", 6: "Saturday"}


OUTSIDE_CLASSROOM_TYPES = ("lab", "library", "counselling", "special")


def is_block_task(task: dict[str, Any]) -> bool:
    """A lab, or a continuous block longer than one period. Any block length is allowed."""
    kind = str(task.get("type", "")).lower()
    length = int(task.get("periodCount") or 1)
    return kind == "lab" or (kind == "continuous" and length > 1)


def needs_classroom(task: dict[str, Any]) -> bool:
    """True when the class sits in a normal classroom (labs, library, counselling, special do not)."""
    if str(task.get("type", "theory")).lower() in OUTSIDE_CLASSROOM_TYPES:
        return False
    return not task.get("outsideClassroom")


def extract_half_days(classes: list[dict[str, Any]]) -> list[tuple[int, str, int, int]]:
    """Return the time-grid halves, retained for schedule diagnostics."""
    days: dict[tuple[int, str], tuple[int, int]] = {}
    for cls in classes:
        periods = max(1, int(cls.get("periodsPerDay", 6) or 6))
        lunch = max(1, min(periods, int(cls.get("lunchAfter", 3) or 3)))
        for day in cls.get("days", [1, 2, 3, 4, 5, 6]):
            for half, start, end in (("FN", 1, lunch), ("AN", lunch + 1, periods)):
                if start <= end:
                    key = (int(day), half)
                    old = days.get(key, (start, end))
                    days[key] = (min(old[0], start), max(old[1], end))
    return [(day, half, start, end) for (day, half), (start, end) in sorted(days.items())]


def is_classroom(room: dict[str, Any]) -> bool:
    return str(room.get("type", room.get("room_type", "classroom"))).lower() in ("classroom", "class_room")


def evaluate_room_count(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate the planned room count only; lab and away blocks are irrelevant here."""
    classes = list(payload.get("classes", []))
    rooms = list(payload.get("rooms", []))
    settings = payload.get("roomPoolSettings") or {}
    rule_configured = (
        payload.get("roomCountRule") is not None
        or settings.get("roomCountRule") is not None
        or settings.get("room_count_rule") is not None
    )
    rule = str(
        payload.get("roomCountRule")
        or settings.get("roomCountRule")
        or settings.get("room_count_rule")
        or "all_assigned_rooms"
    ).strip().lower()
    if rule in ("none", "off", "disabled", "all_rooms"):
        rule = "all_assigned_rooms"

    k = {"n_minus_1": 1, "n_minus_2": 2, "n_minus_3": 3}.get(rule)
    plan_label = {1: "n - 1", 2: "n - 2", 3: "n - 3"}.get(k, "Use all assigned rooms")
    context = payload.get("roomCountContext") or {}
    # n - k is based on all sections sharing this room pool, never only the
    # sections selected for this run. Older snapshots may lack the college
    # count; in that case derive a safe floor from the assigned room inventory
    # so a one-year run cannot accidentally reduce its rooms using scope size.
    configured_n = int(context.get("collegeSectionCount") or context.get("sharedSectionCount") or 0)
    allow_borrow = settings.get("allowBorrow", settings.get("allow_borrow", True)) is not False
    selected_years = {int(cls["year"]) for cls in classes if cls.get("year") is not None}
    classroom_rows = [room for room in rooms if is_classroom(room)]
    assigned_ids: set[str] = set()
    for room in classroom_rows:
        if room.get("active", True) is False:
            continue
        years = room.get("years") or ([room.get("year")] if room.get("year") is not None else [])
        years = {int(year) for year in years if year is not None}
        # Home rooms of the selected year plus assigned rooms eligible for borrowing.
        if not years or years & selected_years or (allow_borrow and years):
            assigned_ids.add(str(room.get("id")))
    assigned = len(assigned_ids)
    n = configured_n if configured_n > 0 else (assigned + (k or 0) if k is not None else assigned)
    n = max(n, assigned)
    rule_row = next((row for row in payload.get("ruleSnapshot", [])
                     if str(row.get("id") or row.get("rule_code") or row.get("evaluator_key") or "") in ("room_count_rule", "room-plan")), {})
    plan_mode = str(rule_row.get("mode") or payload.get("roomPlanMode") or settings.get("roomPlanMode") or "strict").lower()
    strict_policy_rooms = max(1, n - k) if k is not None and n else assigned
    policy_rooms = strict_policy_rooms if plan_mode == "strict" else assigned
    # A run cannot use rooms outside its eligible assigned pool. When a
    # college-wide n - k target exceeds this run's room inventory, all eligible
    # rooms are available rather than rejecting the run for missing rooms.
    planned = min(policy_rooms, assigned) if k is not None and assigned else policy_rooms
    strict_planned = min(strict_policy_rooms, assigned) if k is not None and assigned else strict_policy_rooms
    # Unit callers and imported legacy drafts may omit the room-plan setting.
    # Enforce the room plan only when a coordinator actually supplied one;
    # production generation inputs carry this setting explicitly.
    enforced = bool(n and rule and rule_configured)
    shortfall = max(0, planned - assigned)
    if rule_configured and n and assigned == 0:
        shortfall = max(1, shortfall)
    extra = max(0, assigned - planned)

    # A room reduction plan is viable only when enough section half-days are
    # covered by labs, electives, or other configured away-from-class blocks.
    # Each such event represents one block, regardless of its period length.
    tasks = list(payload.get("tasks", []))
    lab_blocks = sum(
        max(0, int(task.get("blocksPerWeek") or task.get("labBlocksPerWeek") or 1))
        for task in tasks if str(task.get("type", "")).lower() == "lab"
    )
    elective_room_keys: set[tuple[str, str, str]] = set()
    for index, task in enumerate(tasks):
        if not task.get("electiveBlockId"):
            continue
        elective_room_keys.add((
            str(task.get("electiveBlockId")),
            str(task.get("electiveCourseCode") or task.get("subjectCode") or task.get("key") or index),
            str(task.get("alignmentKey") or task.get("key") or index),
        ))
    elective_blocks = len(elective_room_keys)
    other_blocks = sum(max(0, int(count or 0)) for count in (payload.get("otherAwayBlocks") or {}).values())
    other_blocks += sum(
        max(0, int(task.get("blocksPerWeek") or 1))
        for task in tasks
        if str(task.get("type", "")).lower() in ("library", "counselling", "special")
        and task.get("outsideClassroom")
    )

    half_day_keys = {(day, half) for day, half, _, _ in extract_half_days(classes)}
    required_away = sum(
        max(0, sum(int(day in [int(x) for x in cls.get("days", [1, 2, 3, 4, 5, 6])]) for cls in classes) - planned)
        for day, _half in half_day_keys
    ) if k is not None else 0
    supplied = lab_blocks + elective_blocks + other_blocks
    block_shortfall = max(0, required_away - supplied)

    # Weekly classroom capacity: periods that really need a classroom versus planned rooms x periods.
    week_slots = max((len(cls.get("days", [1, 2, 3, 4, 5, 6])) * max(1, int(cls.get("periodsPerDay", 6) or 6))
                      for cls in classes), default=0)
    demand, seen_aligned = 0, set()
    for task in tasks:
        if not needs_classroom(task):
            continue
        length = max(1, int(task.get("periodCount") or 1))
        for cid in task.get("classIds", []):
            if task.get("alignmentKey"):
                key = (str(cid), str(task["alignmentKey"]))
                if key in seen_aligned:
                    continue
                seen_aligned.add(key)
            demand += length
    capacity = planned * week_slots
    min_rooms_needed = -(-demand // week_slots) if week_slots else 0
    capacity_shortfall = max(0, demand - capacity) if (k is not None and n) else 0
    problems = []
    message = (f"Plan {plan_label}: classes {n}, planned rooms {planned}, assigned rooms {assigned}, "
               f"required blocks {required_away}, supplied blocks {supplied}, shortfall {block_shortfall}.")
    if shortfall:
        message += f" Add {shortfall} active classroom room(s) to this plan."
        problems.append({"code": "room_shortfall", "message": message})
    if block_shortfall:
        problems.append({"code": "away_block_shortfall", "message": message})
    if capacity_shortfall:
        cap_message = (f"Plan {plan_label} gives {planned} room(s) = {capacity} room-periods a week, but the classes need "
                       f"{demand}. At least {min_rooms_needed} room(s) are needed; {assigned} are assigned.")
        problems.append({"code": "room_capacity_shortfall", "message": cap_message})
        message = cap_message
    if extra and not capacity_shortfall:
        message += f" {extra} extra room(s) are unused by this plan."
    remedies = []
    if capacity_shortfall:
        if assigned >= min_rooms_needed:
            remedies.append({"code": "use_all_assigned_rooms", "label": f"Use all {assigned} assigned rooms", "rule": "all_assigned_rooms"})
        else:
            remedies.append({"code": "add_room", "label": "Add an active classroom", "shortfall": min_rooms_needed - assigned})
    if shortfall:
        remedies.append({"code": "add_room", "label": "Add an active classroom", "shortfall": shortfall})
    if block_shortfall:
        remedies.append({"code": "add_blocks", "label": "Add away-from-class blocks", "shortfall": block_shortfall})
        remedies.append({"code": "add_room", "label": "Add an active classroom", "shortfall": block_shortfall})
        if rule == "n_minus_3":
            remedies.append({"code": "use_n_minus_2", "label": "Use n - 2 rooms", "rule": "n_minus_2"})
        elif rule == "n_minus_2":
            remedies.append({"code": "use_n_minus_1", "label": "Use n - 1 rooms", "rule": "n_minus_1"})

    # Preserve the room usage breakdown while checking both assigned inventory
    # and the weekly away-block supply required by a reduced room plan.
    per_half_day = []
    per_period = []
    day_periods: set[tuple[int, int]] = set()
    classroom_demand = 0
    for task in tasks:
        kind = str(task.get("type", "theory")).lower()
        if kind in ("lab", "library", "counselling", "special") or (task.get("outsideClassroom") and kind != "elective" and not task.get("electiveBlockId")):
            continue
        groups = 1 if kind == "elective" or task.get("electiveBlockId") else max(1, len(task.get("classIds") or []))
        classroom_demand += max(1, int(task.get("periodCount") or 1)) * groups
    for cls in classes:
        for day in cls.get("days", [1, 2, 3, 4, 5, 6]):
            for period in range(1, max(1, int(cls.get("periodsPerDay", 6) or 6)) + 1):
                day_periods.add((int(day), period))
    physical_supply = assigned * len(day_periods)
    physical_ok = (not rule_configured and assigned == 0) or (classroom_demand <= physical_supply and (assigned > 0 or classroom_demand == 0))
    overrides = payload.get("roomCapacityOverrides") or {}
    for day, period in sorted(day_periods):
        approved_extra = max(0, int(overrides.get(f"{day}:{period}", 0) or 0))
        per_period.append({"day": day, "dayName": DAY_NAMES.get(day, f"Day {day}"), "period": period, "maxRoomsAllowed": planned + approved_extra, "plannedRooms": planned, "approvedExtraRooms": approved_extra})
    for day, half, start, end in extract_half_days(classes):
        classes_in_half = sum(day in [int(x) for x in cls.get("days", [1, 2, 3, 4, 5, 6])] for cls in classes)
        per_half_day.append({
            "day": day,
            "dayName": DAY_NAMES.get(day, f"Day {day}"),
            "halfDay": half,
            "startPeriod": start,
            "endPeriod": end,
            "classesInDay": classes_in_half,
            "assignedRooms": assigned,
            "targetRooms": planned,
            "activeRoomsAvailable": assigned,
            "maxRoomsAllowed": planned,
            "usedRooms": min(assigned, planned),
            "requiredAway": max(0, classes_in_half - planned) if k is not None else 0,
        })
    return {
        "enforced": enforced,
        "rule": rule,
        "planLabel": plan_label,
        "k": k or 0,
        "classesCount": n,
        "classesCountSource": "roomCountContext" if configured_n else "assigned_room_inventory_fallback",
        "selectedClassesCount": len(classes),
        "policyRooms": policy_rooms,
        "activeRooms": assigned,
        "assignedRooms": assigned,
        "plannedRooms": planned,
        "strictPlannedRooms": strict_planned,
        "ruleMode": plan_mode,
        "physicalRoomPeriods": physical_supply,
        "physicalOk": physical_ok,
        "targetRooms": planned,
        "allowBorrow": allow_borrow,
        "inactiveRooms": sum(1 for room in classroom_rows if room.get("active", True) is False),
        "minActiveRoomsAvailable": assigned,
        "requiredAwayPerHalfDay": k or 0,
        "maxRoomsNeeded": planned,
        "halfDaysInWeek": len(per_half_day),
        "requiredLabBlocks": required_away,
        "suppliedLabBlocks": lab_blocks + other_blocks,
        "suppliedElectiveRoomBlocks": elective_blocks,
        "suppliedOtherAwayBlocks": other_blocks,
        "suppliedBlocks": supplied,
        "shortfallBlocks": block_shortfall,
        "extraRooms": extra,
        "shortfallRooms": shortfall,
        "perHalfDay": per_half_day,
        "perPeriod": per_period,
        "requiredRoomPeriods": demand,
        "weeklyRoomCapacity": capacity,
        "minRoomsNeeded": min_rooms_needed,
        "ok": not shortfall and not block_shortfall and not capacity_shortfall,
        "problems": problems,
        "remedies": remedies,
        "warning": None if not shortfall and not block_shortfall and not capacity_shortfall and not extra else message,
        "message": message,
    }
