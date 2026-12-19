"""Shared 1-based period segment and contiguous block start calculations.

Solver candidates, validator events, and wizard settings all use UI period
numbers (P1 is 1). There is no 0-based conversion inside the engine.
"""
from __future__ import annotations

from typing import Any, Iterable


def _excluded_periods(settings: dict[str, Any], day: int) -> set[int]:
    excluded: set[int] = set()
    for key in ("excludedSlots", "breakSlots", "breaks"):
        raw = settings.get(key) or []
        for item in raw:
            try:
                if isinstance(item, dict):
                    slot_day = int(item.get("day", day))
                    period = int(item.get("period"))
                elif isinstance(item, (list, tuple)) and len(item) >= 2:
                    slot_day, period = int(item[0]), int(item[1])
                else:
                    continue
            except (TypeError, ValueError):
                continue
            if slot_day == day:
                excluded.add(period)
    return excluded


def period_segments(settings: dict[str, Any], day: int) -> list[list[int]]:
    """Return contiguous teaching-period segments for a day, using 1-based UI periods.

    Lunch splits a segment after lunchAfter. Excluded/break periods split and are
    removed from segments, so a block cannot span them.
    """
    period_count = max(0, int(settings.get("periodsPerDay", 6) or 6))
    lunch_after = int(settings.get("lunchAfter", 3) or 3)
    excluded = _excluded_periods(settings, day)
    segments: list[list[int]] = []
    current: list[int] = []
    for period in range(1, period_count + 1):
        if period in excluded:
            if current:
                segments.append(current)
                current = []
            continue
        current.append(period)
        if period == lunch_after:
            segments.append(current)
            current = []
    if current:
        segments.append(current)
    return segments


def allowed_start_slots(
    block_length: int,
    segments: Iterable[Iterable[int]],
    allowed_starts: Iterable[int] | None = None,
) -> list[int]:
    """Return valid 1-based starts whose whole block fits in one contiguous segment."""
    length = int(block_length)
    if length < 1:
        return []
    configured = None if allowed_starts is None else {int(value) for value in allowed_starts}
    starts: set[int] = set()
    for raw_segment in segments:
        segment = [int(period) for period in raw_segment]
        for offset in range(0, len(segment) - length + 1):
            window = segment[offset:offset + length]
            if window == list(range(window[0], window[0] + length)):
                if configured is None or window[0] in configured:
                    starts.add(window[0])
    return sorted(starts)


def period_from_start_token(token: Any, settings: dict[str, Any]) -> int | None:
    """Resolve a numeric period or wizard clock time to the shared 1-based period."""
    value = str(token).strip()
    if value.isdigit():
        return int(value)
    if ":" not in value:
        return None
    try:
        first_h, first_m = [int(part) for part in str(settings.get("firstPeriodStart", "08:40")).split(":")[:2]]
        target_h, target_m = [int(part) for part in value.split(":")[:2]]
        first = first_h * 60 + first_m
        target = target_h * 60 + target_m
        period_length = int(settings.get("periodLength", 50) or 50)
        lunch_after = int(settings.get("lunchAfter", 3) or 3)
        lunch_duration = int(settings.get("lunchDuration", 50) or 50)
        periods = int(settings.get("periodsPerDay", 6) or 6)
    except (TypeError, ValueError):
        return None
    for period in range(1, periods + 1):
        start = first + (period - 1) * period_length + (lunch_duration if period > lunch_after else 0)
        if abs(start - target) <= 5:
            return period
    return None


def section_settings(section: dict[str, Any], years: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """Combine year wizard settings with section-specific grid values."""
    year_settings = next((row for row in years if row.get("year") is not None
                          and int(row["year"]) == int(section.get("year", 0))), {})
    return {**year_settings, **section}


def section_allowed_start_slots(
    block_length: int,
    section: dict[str, Any],
    day: int,
    years: Iterable[dict[str, Any]],
    configured_starts: Iterable[Any] | None = None,
) -> list[int]:
    settings = section_settings(section, years)
    starts = None
    if configured_starts is not None:
        starts = {
            period for token in configured_starts
            if (period := period_from_start_token(token, settings)) is not None
        }
    return allowed_start_slots(block_length, period_segments(settings, day), starts)
