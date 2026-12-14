from __future__ import annotations

from typing import Any

DAY_NAMES = {1: "Monday", 2: "Tuesday", 3: "Wednesday", 4: "Thursday", 5: "Friday", 6: "Saturday"}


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
    n = len(classes)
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
        if years & selected_years or (allow_borrow and years):
            assigned_ids.add(str(room.get("id")))
    assigned = len(assigned_ids)
    planned = max(1, n - k) if k is not None and n else assigned
    enforced = bool(n and rule)
    shortfall = max(0, planned - assigned)
    extra = max(0, assigned - planned)
    problems = []
    message = f"Plan {plan_label}: {n} classes -> {planned} rooms; {assigned} rooms assigned."
    if extra:
        message += f" {extra} extra room(s) are unused by this plan."
    elif shortfall == 0:
        message += " Room count matches the plan."

    # Preserve the old field shape for solver/checker callers, but capacity is
    # now checked period-by-period against the room plan, never against lab blocks.
    per_half_day = []
    per_period = []
    day_periods: set[tuple[int, int]] = set()
    for cls in classes:
        for day in cls.get("days", [1, 2, 3, 4, 5, 6]):
            for period in range(1, max(1, int(cls.get("periodsPerDay", 6) or 6)) + 1):
                day_periods.add((int(day), period))
    overrides = payload.get("roomCapacityOverrides") or {}
    for day, period in sorted(day_periods):
        extra = max(0, int(overrides.get(f"{day}:{period}", 0) or 0))
        per_period.append({"day": day, "dayName": DAY_NAMES.get(day, f"Day {day}"), "period": period, "maxRoomsAllowed": planned + extra, "plannedRooms": planned, "approvedExtraRooms": extra})
    for day, half, start, end in extract_half_days(classes):
        per_half_day.append({
            "day": day,
            "dayName": DAY_NAMES.get(day, f"Day {day}"),
            "halfDay": half,
            "startPeriod": start,
            "endPeriod": end,
            "classesInDay": sum(day in [int(x) for x in cls.get("days", [1, 2, 3, 4, 5, 6])] for cls in classes),
            "assignedRooms": assigned,
            "targetRooms": planned,
            "activeRoomsAvailable": assigned,
            "maxRoomsAllowed": planned,
            "usedRooms": min(assigned, planned),
            "requiredAway": 0,
        })
    return {
        "enforced": enforced,
        "rule": rule,
        "planLabel": plan_label,
        "k": k or 0,
        "classesCount": n,
        "activeRooms": assigned,
        "assignedRooms": assigned,
        "plannedRooms": planned,
        "targetRooms": planned,
        "allowBorrow": allow_borrow,
        "inactiveRooms": sum(1 for room in classroom_rows if room.get("active", True) is False),
        "minActiveRoomsAvailable": assigned,
        "requiredAwayPerHalfDay": 0,
        "maxRoomsNeeded": planned,
        "halfDaysInWeek": len(per_half_day),
        "requiredLabBlocks": 0,
        "suppliedLabBlocks": 0,
        "suppliedOtherAwayBlocks": 0,
        "shortfallBlocks": 0,
        "extraRooms": extra,
        "shortfallRooms": shortfall,
        "perHalfDay": per_half_day,
        "perPeriod": per_period,
        # Room-plan advice is informational. Generation itself applies the
        # per-period capacity constraint and reports any actual placement issue.
        "ok": True,
        "problems": problems,
        "remedies": [],
        "warning": message if shortfall else (message if extra else None),
        "message": message,
    }
