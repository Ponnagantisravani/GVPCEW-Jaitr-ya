"""Deterministic CP-SAT timetable solver.

Input is a normalized JSON snapshot. Each task is one class event (or one
combined elective event) with classIds, subjectId, teacherIds, periodCount,
and kind. A lab or continuous task occupies consecutive periods within one
configured timetable segment.
"""
from __future__ import annotations

import time
import hmac
import os
import threading
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from collections import defaultdict
from typing import Any

from fastapi import FastAPI, HTTPException, Header, Depends, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from ortools.sat.python import cp_model
from precheck import precheck as run_precheck
from room_count import evaluate_room_count, is_block_task, is_classroom, needs_classroom
from checker import DAY_NAMES, check_schedule, simulate_and_check_move
from block_slots import allowed_start_slots, period_from_start_token, period_segments, section_settings
from failure_panels import check_row_fix, enrich_failure_with_panels
from lab_capacity import lab_section_limit_facts

app = FastAPI(title="GVPCEW timetable solver", version="1.0.0")
SOLVER_SECRET = os.getenv("TIMETABLE_SOLVER_SECRET", "")
if os.getenv("NODE_ENV") == "production" and not SOLVER_SECRET:
    raise RuntimeError("Production requires TIMETABLE_SOLVER_SECRET.")


def require_solver_secret(x_solver_secret: str = Header(default="")) -> None:
    if SOLVER_SECRET and not hmac.compare_digest(x_solver_secret, SOLVER_SECRET):
        raise HTTPException(status_code=401, detail="Invalid solver service credential.")


class SolveRequest(BaseModel):
    years: list[dict[str, Any]] = Field(default_factory=list)
    periods: list[dict[str, Any]] = Field(default_factory=list)
    classes: list[dict[str, Any]]
    tasks: list[dict[str, Any]]
    teachers: list[dict[str, Any]]
    labVenues: list[dict[str, Any]] = Field(default_factory=list)
    rooms: list[dict[str, Any]] = Field(default_factory=list)
    secondPersons: list[dict[str, Any]] = Field(default_factory=list)
    electiveBlocks: list[dict[str, Any]] = Field(default_factory=list)
    labPrecheck: list[dict[str, Any]] = Field(default_factory=list)
    labTeamPrecheck: list[dict[str, Any]] = Field(default_factory=list)
    lockedCells: list[dict[str, Any]] = Field(default_factory=list)
    blockedSlots: list[dict[str, Any]] = Field(default_factory=list)
    fixedEvents: list[dict[str, Any]] = Field(default_factory=list)
    previous: list[dict[str, Any]] = Field(default_factory=list)
    weights: dict[str, int] = Field(default_factory=dict)
    ruleSnapshot: list[dict[str, Any]] = Field(default_factory=list)
    roomCountRule: str | None = None
    roomCountContext: dict[str, Any] = Field(default_factory=dict)
    roomPlanMode: str = "strict"
    diagnosticBaselineKeys: list[str] = Field(default_factory=list)
    diagnosticRuleIds: list[str] = Field(default_factory=list)
    diagnosticPriorityRuleIds: list[str] = Field(default_factory=list)
    diagnosticTimeLimitSeconds: float = 20.0
    roomCapacityOverrides: dict[str, int] = Field(default_factory=dict)
    roomPoolSettings: dict[str, Any] = Field(default_factory=dict)
    pendingHodEntries: list[dict[str, Any]] = Field(default_factory=list)
    timeLimitSeconds: int = 30
    randomSeed: int = 42
    bestEffort: bool = False
    diagnose: bool = True


def ensure_room_count_rule(payload: SolveRequest) -> dict[str, Any] | None:
    configured = payload.roomCountRule is not None or any((payload.roomPoolSettings or {}).get(key) is not None for key in ("roomCountRule", "room_count_rule"))
    if not configured:
        return None
    row = next((rule for rule in payload.ruleSnapshot if str(rule.get("id") or rule.get("rule_code") or rule.get("evaluator_key") or "") in ("room_count_rule", "room-plan")), None)
    if row is None:
        value = str(payload.roomCountRule or (payload.roomPoolSettings or {}).get("roomCountRule") or (payload.roomPoolSettings or {}).get("room_count_rule") or "all_assigned_rooms")
        row = {"id": "room_count_rule", "rule_code": "room_count_rule", "evaluator_key": "room_count_rule", "title": f"Room plan {value.replace('n_minus_', 'n - ')}", "mode": payload.roomPlanMode or "strict", "weight": 50, "hard": False, "can_ignore": True}
        payload.ruleSnapshot.append(row)
    else:
        row.setdefault("id", "room_count_rule")
        row.setdefault("rule_code", "room_count_rule")
        row.setdefault("evaluator_key", "room_count_rule")
    payload.roomPlanMode = str(row.get("mode") or payload.roomPlanMode or "strict")
    return row


def _teacher_windows(teacher: dict[str, Any], classes: dict[str, dict[str, Any]]) -> set[tuple[int, int]]:
    raw = teacher.get("availableSlots")
    if raw is not None:
        return {(int(x[0]), int(x[1])) for x in raw if len(x) == 2}
    windows: set[tuple[int, int]] = set()
    days = set(int(d) for d in teacher.get("days", [1, 2, 3, 4, 5, 6]))
    max_period = max((int(c.get("periodsPerDay", 6)) for c in classes.values()), default=6)
    lunch_after = min((int(c.get("lunchAfter", 3) or 3) for c in classes.values()), default=3)
    preset = teacher.get("preset", "any")
    for day in days:
        for period in range(1, max_period + 1):
            if preset == "mornings" and period > lunch_after:
                continue
            if preset == "afternoons" and period <= lunch_after:
                continue
            if (day, period) not in {tuple(x) for x in teacher.get("unavailableSlots", [])}:
                windows.add((day, period))
    return windows


# Optional "facts" providers: a rule may explain, with real numbers from the
# grid and the rule parameters, why it can block a run. The diagnosis attaches
# the text to any Strict rule whose relaxation places classes; it does not
# look at rule names.
RULE_FACTS_PROVIDERS = {
    "max_sections_in_labs": lambda raw, params: lab_section_limit_facts(raw, int(params.get("max", 100))),
}

NON_SUBJECT_TYPES = ("lab", "library", "counselling", "special")


def _subject_key(task: dict[str, Any], task_index: int) -> str:
    """Stable subject identity: subjectId, then subjectCode, then subjectName, then a unique key."""
    for field in ("subjectId", "subjectCode", "subjectName"):
        value = task.get(field)
        if value not in (None, ""):
            return str(value).strip().casefold()
    return f"task:{task.get('key') or task_index}"


def _solve_impl(payload: SolveRequest, *, _use_assumptions: bool = False, _require_complete: bool = False, _diagnostic_only: bool = False, _trial_rules: bool = False) -> dict[str, Any]:
    started = time.monotonic()
    classes = {str(c["id"]): c for c in payload.classes}
    teachers = {str(t["id"]): t for t in payload.teachers}
    room_count_rule_record=ensure_room_count_rule(payload)
    if not classes or not payload.tasks:
        return {"status": "infeasible", "explanation": "The HOD handoff contains no classes or teaching assignments.", "solveTimeMs": 0, "events": [], "conflictingRules": [], "dataProblems": [{"id":"empty_hod_handoff","label":"No classes or teaching assignments","message":"The selected HOD sheet has no classes or teaching assignments.","fixAction":"hod_sheet"}], "notPlacedGrouped": [], "bestEffortAvailable": True}

    initial_precheck = run_precheck(payload.model_dump())
    block_fit_check = next((check for check in initial_precheck.get("checks", []) if check.get("code") == "block_start_fit"), None)
    precheck_data_problems = [
        {"id":f"block-start-{index}","label":item.get("subjectName") or item.get("course") or "Block does not fit timetable segments","message":item.get("message","A block does not fit inside a timetable segment."),"fixAction":"timetable_grid"}
        for index,item in enumerate((block_fit_check or {}).get("items",[]),1) if item.get("ok") is False
    ]

    teacher_check = next((c for c in initial_precheck.get("checks", []) if c.get("code") == "teacher_load"), None)
    overloads = [i for i in (teacher_check or {}).get("items", []) if i.get("ok") is False and i.get("kind") in ("over_week", "over_avail")]
    if overloads:  # no timetable can exist: say so at once instead of searching until the time limit
        return {
            "status": "infeasible",
            "explanation": overloads[0]["message"] + (f" ({len(overloads)} teachers are over their limit.)" if len(overloads) > 1 else ""),
            "solveTimeMs": int((time.monotonic() - started) * 1000),
            "events": [],
            "conflictingRules": [{"id": f"teacher-load-{i}", "label": "Teacher weekly limit", "mode": "strict", "message": o["message"]} for i, o in enumerate(overloads, 1)],
            "suggestions": [{"id": f"teacher-remedy-{i}", "kind": "weekly_limit", "description": f"Reassign some of {o['teacher']}'s classes or raise the weekly limit", "verified": False, "cost": {"affectedTeachers": [o["teacherId"]]}} for i, o in enumerate(overloads, 1)],
            "precheck": initial_precheck,
        }
    room_eval = evaluate_room_count(payload.model_dump())
    if not room_eval.get("physicalOk", True):
        precheck_data_problems.append({"id":"physical-room-capacity","label":"Assigned classrooms have insufficient weekly capacity","message":room_eval["message"],"fixAction":"rooms_labs"})

    model = cp_model.CpModel()
    # Rule controls are data-driven. Each teacher can define a first-hour rule
    # key and label; fixed events can likewise carry a rule key. Keeping these
    # controls in the input avoids embedding teacher names in the engine.
    assumption_rules: dict[str, dict[str, Any]] = {}
    assumption_index_to_rule: dict[int, str] = {}
    def rule_assumption(rule: dict[str, Any], default_key: str) -> Any | None:
        if rule.get("hard") is True or rule.get("can_ignore") is False or not _use_assumptions:
            return None
        mode = str(rule.get("mode", "strict"))
        if mode == "ignored":
            return None
        key = str(rule.get("ruleId") or rule.get("key") or default_key)
        if key not in assumption_rules:
            assumption_rules[key] = {"id": key, "label": str(rule.get("label") or rule.get("title") or key), "mode": mode, "weight": max(1, int(rule.get("weight") or 50)),
                                     "teacherId": rule.get("teacherId") or default_key.rsplit(":", 1)[-1] if default_key.startswith("teacher_first_hour:") else rule.get("teacherId"),
                                     "relaxations": list(rule.get("relaxations") or []), "facts": rule.get("facts")}
        literal = model.NewBoolVar(f"rule_{len(assumption_rules)}")
        if mode == "strict":
            model.AddAssumption(literal)
            assumption_index_to_rule[literal.Index()] = key
        return literal
    choices: list[dict[str, Any]] = []
    by_task: dict[int, list[dict[str, Any]]] = {}
    unplaced_vars: dict[int, Any] = {}
    previous_by_key = {str(item.get("taskKey")): (int(item.get("day", 0)), int(item.get("period", 0))) for item in payload.previous if item.get("taskKey")}
    soft_terms=[]
    windows = {tid: _teacher_windows(t, classes) for tid, t in teachers.items()}
    blocked_teachers = {(str(x.get("teacherId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.blockedSlots if x.get("teacherId")}
    blocked_rooms = {(str(x.get("roomId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.blockedSlots if x.get("roomId")}
    blocked_classes = {(str(x.get("sectionId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.blockedSlots if x.get("sectionId")}
    blocked_classroom = {(str(x.get("sectionId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.blockedSlots if x.get("sectionId") and x.get("classroomBlock")}
    for section in payload.classes:
        for slot in section.get("excludedSlots", []):
            if isinstance(slot, dict):
                day, period = slot.get("day"), slot.get("period")
            elif isinstance(slot, (list, tuple)) and len(slot) == 2:
                day, period = slot
            else:
                continue
            try:
                blocked_classes.add((str(section.get("id")), int(day), int(period)))
            except (TypeError, ValueError):
                continue
    # Theory classes may only use classrooms; lab rooms are chosen through the lab's own room groups.
    room_ids = [str(r["id"]) for r in payload.rooms if r.get("active", True) and is_classroom(r)]
    room_by_id = {str(r["id"]): r for r in payload.rooms if r.get("active", True)}
    rooms_by_year: dict[int, list[str]] = {}
    for room in payload.rooms:
        if room.get("active", True) and is_classroom(room) and room.get("year") is not None:
            rooms_by_year.setdefault(int(room["year"]), []).append(str(room["id"]))
    rooms_by_year = {year: sorted(set(ids)) for year, ids in rooms_by_year.items()}
    task_room_pools: dict[int, tuple[int, list[str]]] = {}
    pools_by_year: dict[int, set[tuple[str, ...]]] = {}
    for index, task in enumerate(payload.tasks):
        if task.get("type") in ("library", "counselling", "special"):
            class_info = classes.get(str((task.get("classIds") or [None])[0]), {})
            task_room_pools[index] = (int(class_info.get("year", 0)), [])
            continue
        if is_block_task(task):
            continue
        class_info = classes.get(str((task.get("classIds") or [None])[0]), {})
        year = int(class_info.get("year", 0))
        raw_pool = task.get("roomIds") if "roomIds" in task else (rooms_by_year.get(year) or room_ids)
        raw_pool = raw_pool or []
        pool = sorted({str(rid) for rid in raw_pool if str(rid) in set(room_ids)})
        if not pool:
            if payload.rooms or task.get("roomIds"):
                task_room_pools[index] = (year, [])
                continue
            task_room_pools[index] = (year, [])
            continue
        task_room_pools[index] = (year, pool)
        pools_by_year.setdefault(year, set()).add(tuple(pool))
    compact_room_pools = {year: next(iter(pools)) for year, pools in pools_by_year.items() if len(pools) == 1}
    active_lab_start_rules = [
        rule for rule in payload.ruleSnapshot
        if str(rule.get("evaluator_key") or rule.get("rule_code") or "") == "lab_start_slots"
        and str(rule.get("mode") or "strict") != "ignored"
        and str(rule.get("status") or "active") != "ignored"
        and (rule.get("params") or {}).get("starts")
    ]

    def allowed_block_starts(task: dict[str, Any], day: int, length: int, *, apply_lab_rules: bool = True) -> list[int]:
        sections = [classes.get(str(cid)) for cid in task.get("classIds", [])]
        sections = [section for section in sections if section]
        if not sections:
            return []
        starts: set[int] | None = None
        for section in sections:
            settings = section_settings(section, payload.years)
            segments = period_segments(settings, day)
            section_starts = set(allowed_start_slots(length, segments))
            if apply_lab_rules and task.get("type") == "lab":
                for rule in active_lab_start_rules:
                    configured = {
                        period for token in (rule.get("params") or {}).get("starts", [])
                        if (period := period_from_start_token(token, settings)) is not None
                    }
                    section_starts.intersection_update(allowed_start_slots(length, segments, configured))
            starts = section_starts if starts is None else starts.intersection(section_starts)
        return sorted(starts or ())

    def eligible(candidate: dict[str, Any]) -> bool:
        task = candidate["task"]
        day, start, length = candidate["day"], candidate["period"], candidate["length"]
        for cid in task["classIds"]:
            cls = classes.get(str(cid))
            if not cls or day not in [int(x) for x in cls.get("days", [1, 2, 3, 4, 5, 6])]:
                return False
            if start + length - 1 > int(cls.get("periodsPerDay", 6)):
                return False
        for tid in task["teacherIds"] + task.get("secondPersonIds", []):
            teacher=teachers.get(tid,{})
            if (teacher.get("availabilityMode") or "strict")!="preferred" and (tid not in windows or any((day, p) not in windows[tid] for p in range(start, start + length))):
                return False
            if any((tid, day, p) in blocked_teachers for p in range(start, start + length)):
                return False
        for cid in task["classIds"]:
            if any((cid, day, p) in blocked_classes for p in range(start, start + length)):
                return False
        if candidate.get("labRoomIds") and any((rid, day, p) in blocked_rooms for rid in candidate["labRoomIds"] for p in range(start, start + length)):
            return False
        if candidate.get("roomId") and any((str(candidate["roomId"]), day, p) in blocked_rooms for p in range(start, start + length)):
            return False
        return True

    for task_index, task in enumerate(payload.tasks):
        task = {**task, "classIds": [str(x) for x in task.get("classIds", [])], "teacherIds": [str(x) for x in task.get("teacherIds", [])], "secondPersonIds": [str(x) for x in task.get("secondPersonIds", [])]}
        if not task["classIds"] or (not task["teacherIds"] and task.get("type") not in ("library", "counselling", "special")):
            raise HTTPException(422, f"{task.get('subjectName', 'A teaching assignment')} is missing its class or teacher.")
        length = int(task.get("periodCount", 1))
        if length < 1:
            raise HTTPException(422, f"{task.get('subjectName', 'An assignment')} must use at least one period.")
        if length not in (1, 3) and task.get("type") not in ("lab", "continuous"):
            raise HTTPException(422, f"{task.get('subjectName', 'An assignment')} must use one period, a lab block, or a continuous block.")
        if task.get("type") == "lab" and length < 2:
            raise HTTPException(422, f"{task.get('subjectName', 'A lab')} is a lab block and needs at least two periods.")
        if task.get("type") == "lab" and task.get("requiresAssistant", True) and not task.get("secondPersonOptions") and len(task["teacherIds"]) < 2:
            precheck_data_problems.append({"id":f"lab-team:{task.get('key',task_index)}","label":f"{task.get('subjectName','A lab')} has no complete teaching team","message":f"{task.get('subjectName','A lab')} needs a main teacher and at least one assistant.","fixAction":"hod_sheet"})
            task["missingAssistant"]=True
        task["length"] = length
        task["lockedSlots"] = [x for x in payload.lockedCells if str(x.get("taskKey", "")) == str(task.get("key", ""))]
        task["alignmentKey"] = str(task.get("alignmentKey", ""))
        days = sorted({d for cid in task["classIds"] for d in classes.get(cid, {}).get("days", [1, 2, 3, 4, 5, 6])})
        if task.get("allowedDays"):
            days = sorted(set(days).intersection(int(day) for day in task["allowedDays"]))
        maxp = min((int(classes[cid].get("periodsPerDay", 6)) for cid in task["classIds"] if cid in classes), default=6)
        fixed_period = task.get("fixedPeriod")
        is_block = length > 1 and task.get("type") in ("lab", "continuous")
        candidates = []
        year, allowed_rooms = task_room_pools.get(task_index, (0, []))
        compact_rooms = compact_room_pools.get(year)
        for day in days:
            if task.get("fixedDay") and day != int(task["fixedDay"]):
                continue
            if task.get("missingAssistant") or (payload.rooms and not allowed_rooms and task.get("type") not in ("lab","library","counselling","special","continuous")):
                starts=[]
            elif is_block:
                # Candidate starts satisfy hard day-segment boundaries. Rule
                # restrictions are attached below as relaxable constraints.
                starts = allowed_block_starts(task, int(day), length, apply_lab_rules=False)
            elif fixed_period:
                starts = [int(fixed_period)]
            else:
                starts = list(range(1, maxp + 1))
            if fixed_period:
                starts = [period for period in starts if period == int(fixed_period)]
            for period in starts:
                if task.get("fixedPeriod") and period != int(task["fixedPeriod"]):
                    continue
                if period in [int(x) for x in (task.get("disallowedPeriods") or [])]:
                    continue
                if any(day != int(lock.get("day", -1)) or period != int(lock.get("period", -1)) for lock in task["lockedSlots"]):
                    continue
                assistant_options = task.get("secondPersonOptions") or [None]
                for assistant in assistant_options:
                    candidate_task = dict(task, secondPersonIds=[str(assistant)] if assistant else [])
                    row = {"task": candidate_task, "taskIndex": task_index, "day": int(day), "period": int(period), "length": length, "venueId": None, "roomId": None, "var": None}
                    if task.get("type") == "lab":
                        room_by_id_local={str(room.get("id")):room for room in payload.rooms if room.get("active",True)}
                        groups=task.get("roomGroups") or [[str(room_id)] for room_id in (task.get("roomIds") or [])]
                        for room_group in groups:
                            ids=[str(room_id) for room_id in room_group]
                            group_rooms=[room_by_id_local.get(room_id) for room_id in ids]
                            if not ids or any(not room or room.get("type") not in ("lab","projects_lab") for room in group_rooms):
                                continue
                            if any(room.get("capacity") and int(task.get("batchSize",0))>int(room["capacity"]) for room in group_rooms):
                                continue
                            specific=dict(row,roomId=ids[0],venueId=(task.get("roomGroupVenues") or {}).get(ids[0]),labRoomIds=ids)
                            if eligible(specific):candidates.append(specific)
                    elif task.get("type") in ("library", "counselling", "special") or (task.get("type") == "continuous" and not (allowed_rooms or compact_rooms)):
                        specific=dict(row,roomId=None,roomCapacityYear=None,allowedRoomIds=[])
                        if eligible(specific):candidates.append(specific)
                    else:
                        if compact_rooms:
                            specific = dict(row, roomId=None, roomCapacityYear=year, allowedRoomIds=list(compact_rooms))
                            if eligible(specific):
                                candidates.append(specific)
                        else:
                            for room_id in allowed_rooms or [None]:
                                room_info=room_by_id.get(str(room_id),{}) if room_id else {}
                                if room_info.get("capacity") and int(task.get("batchSize",0))>int(room_info["capacity"]):
                                    continue
                                specific = dict(row, roomId=str(room_id) if room_id else None, roomCapacityYear=None, allowedRoomIds=[str(room_id)] if room_id else [])
                                if eligible(specific):
                                    candidates.append(specific)
        variables=[]
        for ci, candidate in enumerate(candidates):
            candidate["var"] = model.NewBoolVar(f"t{task_index}_c{ci}")
            variables.append(candidate["var"])
            choices.append(candidate)
            for tid in candidate["task"]["teacherIds"] + candidate["task"].get("secondPersonIds", []):
                teacher=teachers.get(tid,{})
                if (teacher.get("availabilityMode") or "strict")=="preferred":
                    unavailable=sum(1 for p in range(candidate["period"],candidate["period"]+candidate["length"]) if (candidate["day"],p) not in windows.get(tid,set()))
                    if unavailable:
                        soft_terms.append(candidate["var"]*unavailable*max(1,int(teacher.get("availabilityWeight",1000))))
        unplaced = model.NewBoolVar(f"t{task_index}_not_placed")
        model.AddExactlyOne(variables + [unplaced])
        if _require_complete:
            model.Add(unplaced == 0)
        unplaced_vars[task_index] = unplaced
        by_task[task_index] = candidates

    # Allowed lab starts are rule constraints, not candidate-generation
    # filters. Keeping every structurally legal start lets Strict rules be
    # trialled as Preferred/ Ignored without changing the hard block model.
    for rule in active_lab_start_rules:
        mode=str(rule.get("mode") or "strict")
        rid=str(rule.get("id") or rule.get("rule_code") or "lab_start_slots")
        title=str(rule.get("title") or "Allowed lab starts")
        # A preferred rule must outrank a stale published-slot hint.
        weight=max(10000,int(rule.get("weight") or 50))
        literal=rule_assumption({"ruleId":rid,"label":title,"mode":mode,"weight":weight},rid)
        configured_tokens=(rule.get("params") or {}).get("starts",[])
        for candidate in choices:
            task=candidate["task"]
            if str(task.get("type") or "").lower()!="lab":
                continue
            allowed=True
            for cid in task.get("classIds",[]):
                section=classes.get(str(cid))
                if not section:
                    allowed=False;break
                settings=section_settings(section,payload.years)
                configured={period for token in configured_tokens if (period:=period_from_start_token(token,settings)) is not None}
                if candidate["period"] not in allowed_start_slots(int(task["length"]),period_segments(settings,candidate["day"]),configured):
                    allowed=False;break
            if allowed:
                continue
            if mode=="strict":
                restriction=model.Add(candidate["var"]==0)
                if literal is not None:restriction.OnlyEnforceIf(literal)
            elif mode=="preferred":
                soft_terms.append(candidate["var"]*weight)

    # A retry uses the previous run's complete candidate as a CP-SAT hint.
    for task_index, candidates in by_task.items():
        if not candidates:
            continue
        prior = previous_by_key.get(str(candidates[0]["task"].get("key", "")))
        if prior:
            for candidate in candidates:
                model.AddHint(candidate["var"], int((candidate["day"], candidate["period"]) == prior))
            model.AddHint(unplaced_vars[task_index], 0)

    # Resource collisions are encoded as at-most-one constraints per occupied
    # time slot, avoiding a quadratic candidate-pair expansion.
    claims=defaultdict(list)
    room_capacity_claims=defaultdict(list)
    class_claims=defaultdict(lambda: {"regular": defaultdict(list), "elective": defaultdict(list)})
    aligned=defaultdict(list)
    elective_room_tasks=defaultdict(list)
    for task_index,candidates in by_task.items():
        if candidates and candidates[0]["task"].get("alignmentKey"):
            aligned[candidates[0]["task"]["alignmentKey"]].append(task_index)
        if candidates and candidates[0]["task"].get("electiveBlockId"):
            task=candidates[0]["task"]
            elective_room_tasks[(str(task.get("electiveBlockId")),str(task.get("electiveCourseCode") or task.get("subjectCode") or task.get("key")))].extend(candidates)
        for candidate in candidates:
            task=candidate["task"]
            resources=[("person",x) for x in task["teacherIds"]+task["secondPersonIds"]]
            for room_id in candidate.get("labRoomIds",[]):resources.append(("room",room_id))
            if candidate.get("roomId") is not None and str(candidate["roomId"]) not in {str(x) for x in candidate.get("labRoomIds", [])}:
                resources.append(("room",candidate["roomId"]))
            for resource in resources:
                for period in range(candidate["period"],candidate["period"]+candidate["length"]):
                    claims[(resource[0],resource[1],candidate["day"],period)].append(candidate["var"])
            if candidate.get("roomCapacityYear") is not None:
                for period in range(candidate["period"],candidate["period"]+candidate["length"]):
                    room_capacity_claims[(candidate["roomCapacityYear"],candidate["day"],period)].append(candidate["var"])
            for cid in task["classIds"]:
                for period in range(candidate["period"],candidate["period"]+candidate["length"]):
                    slot=class_claims[(cid,candidate["day"],period)]
                    if task.get("type")=="elective" or task.get("electiveBlockId"):
                        slot["elective"][task.get("alignmentKey",task.get("key"))].append(candidate["var"])
                    else:
                        slot["regular"][task_index].append(candidate["var"])
    for variables in claims.values():
        if len(variables)>1:
            model.AddAtMostOne(variables)
    section_blocks=defaultdict(list)
    faculty_lab_days=defaultdict(list)
    for candidate in choices:
        if candidate["task"].get("type") in ("lab","continuous") and not candidate["task"].get("electiveBlockId"):
            for cid in candidate["task"]["classIds"]:
                section_blocks[(cid,candidate["day"])].append(candidate["var"])
        if candidate["task"].get("type")=="lab" and not candidate["task"].get("electiveBlockId"):
            for tid in candidate["task"]["teacherIds"]+candidate["task"].get("secondPersonIds",[]):
                faculty_lab_days[(tid,candidate["day"])].append(candidate["var"])
    for variables in section_blocks.values():
        model.AddAtMostOne(variables)
    blocked_lab_days={(str(slot.get("sectionId")),int(slot.get("day",0))) for slot in payload.blockedSlots if slot.get("sectionId") and slot.get("labGroup")}
    for section_id,day in blocked_lab_days:
        variables=section_blocks.get((section_id,day),[])
        if variables:model.Add(sum(variables)==0)
    for variables in faculty_lab_days.values():
        model.AddAtMostOne(variables)
    blocked_teacher_lab_days={(str(slot.get("teacherId")),int(slot.get("day",0))) for slot in payload.blockedSlots if slot.get("teacherId") and slot.get("labGroup")}
    for teacher_id,day in blocked_teacher_lab_days:
        variables=faculty_lab_days.get((teacher_id,day),[])
        if variables:model.Add(sum(variables)==0)
    for (year,_,_),variables in room_capacity_claims.items():
        model.Add(sum(variables)<=len(compact_room_pools[year]))

    # The plan is a hard classroom capacity at each period. A section in a
    # lab/outside-classroom task does not consume classroom capacity.
    room_plan_assumption = None
    if room_eval["enforced"]:
        room_mode = str(payload.roomPlanMode or "strict")
        room_weight = max(1, int(next((row.get("weight",50) for row in payload.ruleSnapshot if str(row.get("id") or row.get("rule_code"))=="room_count_rule"),50) or 50))
        room_rule_id=str((room_count_rule_record or {}).get("id") or "room_count_rule")
        strict_planned_rooms = int(room_eval.get("strictPlannedRooms", room_eval.get("plannedRooms", 0)))
        active_physical_rooms = int(room_eval.get("activeRooms", strict_planned_rooms))
        if strict_planned_rooms < active_physical_rooms:
            room_plan_assumption = rule_assumption({"ruleId":room_rule_id,"label":f"Room plan {room_eval['planLabel']}","mode":room_mode,"weight":room_weight},room_rule_id)
        for slot in room_eval.get("perPeriod", []):
            day, period = int(slot["day"]), int(slot["period"])
            cap = int(slot["maxRoomsAllowed"])
            room_demand = []
            for cid, cls in classes.items():
                if day not in [int(x) for x in cls.get("days", [1, 2, 3, 4, 5, 6])]:
                    continue
                p_vars = [
                    c["var"] for c in choices
                    if cid in c["task"]["classIds"]
                    and c["day"] == day
                    and c["period"] <= period < c["period"] + c["length"]
                    and needs_classroom(c["task"])
                ]
                if p_vars:
                    needs_room = model.NewBoolVar(f"needs_room_{cid}_{day}_{period}")
                    model.AddMaxEquality(needs_room, p_vars)
                    room_demand.append(needs_room)
            if room_demand:
                already_using=sum(1 for section_id,slot_day,slot_period in blocked_classroom if slot_day==day and slot_period==period and section_id in classes)
                if room_mode == "strict":
                    # Physical active-room inventory is always hard, including
                    # when the n-k preference assumption is relaxed.
                    model.Add(sum(room_demand) + already_using <= int(room_eval.get("activeRooms",cap)))
                    room_limit=model.Add(sum(room_demand) + already_using <= int(room_eval.get("strictPlannedRooms",cap)))
                    if room_plan_assumption is not None:
                        room_limit.OnlyEnforceIf(room_plan_assumption)
                else:
                    model.Add(sum(room_demand) + already_using <= int(room_eval.get("activeRooms",cap)))
                    if room_mode == "preferred":
                        excess=model.NewIntVar(0,max(0,len(room_demand)+already_using),f"room_plan_excess_{day}_{period}")
                        model.Add(excess>=sum(room_demand)+already_using-int(room_eval.get("strictPlannedRooms",cap)))
                        soft_terms.append(excess*room_weight)
    for (class_id,day,period),slot in class_claims.items():
        occupied=[v for variables in slot["regular"].values() for v in variables]
        for index,variables in enumerate(slot["elective"].values()):
            present=model.NewBoolVar(f"class_{class_id}_{day}_{period}_elective_{index}")
            model.AddMaxEquality(present,variables)
            occupied.append(present)
        if len(occupied)>1:
            model.AddAtMostOne(occupied)

    # All sections/groups sharing an elective alignment key select the same
    # day and start period, while still using their own teachers/resources.
    for task_indices in aligned.values():
        if len(task_indices)<2: continue
        reference=task_indices[0]
        positions={(c["day"],c["period"]) for c in by_task[reference]}
        for other in task_indices[1:]:
            positions |= {(c["day"],c["period"]) for c in by_task[other]}
            for day,period in positions:
                left=[c["var"] for c in by_task[reference] if c["day"]==day and c["period"]==period]
                right=[c["var"] for c in by_task[other] if c["day"]==day and c["period"]==period]
                model.Add(sum(left)==sum(right))

    # Per-teacher weekly and daily caps and first-period limits.
    first_counts=[]
    gap_weight=int(payload.weights.get("teacherGaps",0))
    for tid, teacher in teachers.items():
        teacher_choices = [c for c in choices if tid in c["task"]["teacherIds"] or tid in c["task"]["secondPersonIds"]]
        if not teacher_choices:
            continue
        max_week = int(teacher.get("maxPerWeek", 60))
        blocked_week=len({(blocked_tid,day,period) for blocked_tid,day,period in blocked_teachers if blocked_tid==tid})
        model.Add(sum(c["var"] * c["length"] for c in teacher_choices) <= max(0,max_week-blocked_week))
        for day in range(1, 7):
            daily = [c for c in teacher_choices if c["day"] == day]
            if daily:
                blocked_day=len({period for blocked_tid,blocked_day,period in blocked_teachers if blocked_tid==tid and blocked_day==day})
                model.Add(sum(c["var"] * c["length"] for c in daily) <= max(0,int(teacher.get("maxPerDay", 12))-blocked_day))
        first = [c for c in teacher_choices if c["period"] == 1]
        published_first = sum(1 for blocked_tid, _, period in blocked_teachers if tid == blocked_tid and period == 1)
        limit = min(7, max(0, int(teacher.get("firstPeriodLimit", 1))))
        limit = max(0, limit - published_first)
        first_count=model.NewIntVar(0,len(first),f"first_count_{tid}")
        model.Add(first_count==sum(c["var"] for c in first))
        first_theory_choices = [c for c in first if c["task"].get("type")=="theory"]
        max_p1_theory_days = len({c["day"] for c in first_theory_choices})
        if first_theory_choices and max_p1_theory_days > limit:
            cap_rule = teacher.get("firstHourRule") or {"key": f"teacher_first_hour:{tid}", "label": f"First-hour limit for {teacher.get('name', tid)}", "teacherId": tid, "mode": "strict", "relaxations": [{"kind": "raise_limit", "teacherId": tid, "from": limit, "to": limit + 1}]}
            cap_assumption = rule_assumption(cap_rule, f"teacher_first_hour:{tid}")
            first_theory = sum(c["var"] for c in first_theory_choices)
            if cap_rule.get("mode", "strict") == "strict" and cap_assumption is not None:
                model.Add(first_theory <= limit).OnlyEnforceIf(cap_assumption)
            elif cap_rule.get("mode") == "preferred":
                violation = model.NewIntVar(0, len(first), f"first_hour_excess_{tid}")
                model.Add(violation >= first_theory - limit)
                soft_terms.append(violation * max(1, int(cap_rule.get("weight", 1000))))
            elif cap_rule.get("mode", "strict") == "strict":
                model.Add(first_theory <= limit)
        lab_first=[c["var"] for c in first if c["task"].get("type")=="lab"]
        published_lab_first=sum(1 for slot in payload.blockedSlots if str(slot.get("teacherId"))==tid and int(slot.get("period",0))==1 and slot.get("labGroup"))
        if lab_first and teacher.get("maxMorningLabs") is not None:
            model.Add(sum(lab_first)<=max(0,int(teacher["maxMorningLabs"])-published_lab_first))
        first_counts.append(first_count)

    # Fixed events (honours, library, counselling, locked cells) are expressed
    # as required task placements and therefore share the same collision rules.
    for fixed in payload.fixedEvents:
        matching = [c for c in choices if c["task"].get("fixedKey") == fixed.get("key")]
        fixed_rule = fixed.get("rule") or {"key": f"fixed:{fixed.get('key')}", "label": fixed.get("label", f"Fixed placement {fixed.get('key')}"), "mode": "strict", "relaxations": [{"kind": "move_fixed", "fixedKey": fixed.get("key")}]}
        fixed_assumption = rule_assumption(fixed_rule, f"fixed:{fixed.get('key')}")
        matching_here = [c["var"] for c in matching if c["day"] == int(fixed["day"]) and c["period"] == int(fixed["period"])]
        if fixed_assumption is not None and fixed_rule.get("mode", "strict") == "strict":
            model.Add(sum(matching_here) == 1).OnlyEnforceIf(fixed_assumption)
        elif fixed_rule.get("mode", "strict") == "strict":
            model.Add(sum(matching_here) == 1)
        elif fixed_rule.get("mode") == "preferred":
            missed = model.NewBoolVar(f"fixed_missed_{fixed.get('key')}")
            model.Add(sum(matching_here) + missed == 1)
            soft_terms.append(missed * max(1, int(fixed_rule.get("weight", 1000))))

    # Pre-index choices by teacher, (teacher, day), and (day, period) for O(1) rule construction.
    choices_by_teacher: dict[str, list[dict[str, Any]]] = defaultdict(list)
    choices_by_teacher_day: dict[tuple[str, int], list[dict[str, Any]]] = defaultdict(list)
    lab_choices_by_day_period: dict[tuple[int, int], list[Any]] = defaultdict(list)
    for c in choices:
        seen_t: set[str] = set()
        for tid in c["task"]["teacherIds"] + c["task"]["secondPersonIds"]:
            if tid not in seen_t:
                seen_t.add(tid)
                choices_by_teacher[tid].append(c)
                choices_by_teacher_day[(tid, c["day"])].append(c)
        if c["task"].get("type") == "lab":
            for p in range(c["period"], c["period"] + c["length"]):
                lab_choices_by_day_period[(c["day"], p)].append(c["var"])

    deferred_soft_builders: list[Any] = []

    # Data-driven college, department, semester, section, and teacher rules from ruleSnapshot.
    seen_snapshot_rules: set[str] = set()
    for r_idx, rule in enumerate(payload.ruleSnapshot):
        mode = str(rule.get("mode") or "strict")
        if mode == "ignored" or rule.get("hard") is True or rule.get("can_ignore") is False:
            continue
        code = str(rule.get("evaluator_key") or rule.get("rule_code") or "")
        rid = str(rule.get("id") or f"{code}:{r_idx}")
        if rid in seen_snapshot_rules:
            continue
        seen_snapshot_rules.add(rid)
        if code in ("no_teacher_clash", "no_room_clash", "weekly_periods_match", "lab_continuous", "cross_year_busy", "availability_window", "first_hour_caps", "elective_sync", "room_count_rule", "lab_start_slots"):
            continue
        params = rule.get("params") or {}
        scope_ref = str(rule.get("scope_ref") or "")
        title = str(rule.get("title") or code)
        weight = max(1, int(rule.get("weight") or 50))
        rule_meta = {"ruleId": rid, "key": rid, "label": title, "mode": mode, "teacherId": scope_ref if rule.get("scope_type") == "teacher" else None,
                     "relaxations": [{"kind": "make_preferred", "ruleId": rid, "label": title}]}
        facts_provider = RULE_FACTS_PROVIDERS.get(code)
        if facts_provider is not None:
            try:
                rule_facts = facts_provider(payload.model_dump(), params)
            except Exception:
                rule_facts = None
            if rule_facts:
                rule_meta["facts"] = rule_facts
        assump = rule_assumption(rule_meta, rid)

        if code == "never_first_hour" and scope_ref:
            hits = [c["var"] for c in choices_by_teacher.get(scope_ref, ()) if c["period"] == 1]
            if hits:
                if mode == "strict" and assump is not None:
                    model.Add(sum(hits) == 0).OnlyEnforceIf(assump)
                elif mode == "strict":
                    model.Add(sum(hits) == 0)
                elif mode == "preferred":
                    soft_terms.extend(v * weight for v in hits)
        elif code == "avoid_slot" and scope_ref:
            td, tp = int(params.get("day", 0)), int(params.get("period", 0))
            hits = [c["var"] for c in choices_by_teacher_day.get((scope_ref, td), ()) if c["period"] <= tp < c["period"] + c["length"]]
            if hits:
                if mode == "strict" and assump is not None:
                    model.Add(sum(hits) == 0).OnlyEnforceIf(assump)
                elif mode == "strict":
                    model.Add(sum(hits) == 0)
                elif mode == "preferred":
                    soft_terms.extend(v * weight for v in hits)
        elif code == "finish_by" and scope_ref:
            last_p = int(params.get("last_period", 6)) if str(params.get("last_period", "")).isdigit() else 6
            ext_days = int(params.get("extended_days", 0))
            late_day_vars = []
            for day in range(1, 7):
                late_hits = [c["var"] for c in choices_by_teacher_day.get((scope_ref, day), ()) if (c["period"] + c["length"] - 1) > last_p]
                if late_hits:
                    late_day = model.NewBoolVar(f"late_{rid}_{day}")
                    model.AddMaxEquality(late_day, late_hits)
                    late_day_vars.append(late_day)
            if late_day_vars:
                if mode == "strict" and assump is not None:
                    model.Add(sum(late_day_vars) <= ext_days).OnlyEnforceIf(assump)
                elif mode == "strict":
                    model.Add(sum(late_day_vars) <= ext_days)
                elif mode == "preferred":
                    excess = model.NewIntVar(0, 6, f"late_excess_{rid}")
                    model.Add(excess >= sum(late_day_vars) - ext_days)
                    soft_terms.append(excess * weight)
        elif code == "max_morning_labs" and scope_ref:
            hits = [c["var"] for c in choices_by_teacher.get(scope_ref, ()) if c["task"].get("type") == "lab" and c["period"] == 1]
            mx = int(params.get("max", 6))
            if hits:
                if mode == "strict" and assump is not None:
                    model.Add(sum(hits) <= mx).OnlyEnforceIf(assump)
                elif mode == "strict":
                    model.Add(sum(hits) <= mx)
                elif mode == "preferred":
                    excess = model.NewIntVar(0, len(hits), f"mlab_excess_{rid}")
                    model.Add(excess >= sum(hits) - mx)
                    soft_terms.append(excess * weight)
        elif code == "max_periods_per_day":
            mx = int(params.get("max", 6))
            t_scope = [scope_ref] if scope_ref and scope_ref in teachers else list(teachers.keys())
            if mode == "strict":
                for tid in t_scope:
                    for day in range(1, 7):
                        daily = choices_by_teacher_day.get((tid, day))
                        if daily:
                            expr = sum(c["var"] * c["length"] for c in daily)
                            if assump is not None:
                                model.Add(expr <= mx).OnlyEnforceIf(assump)
                            else:
                                model.Add(expr <= mx)
            elif mode == "preferred":
                def _build_mp(obj, _t=t_scope, _mx=mx, _rid=rid, _w=weight):
                    for tid in _t:
                        for day in range(1, 7):
                            daily = choices_by_teacher_day.get((tid, day))
                            if daily:
                                excess = model.NewIntVar(0, 12, f"maxpd_excess_{_rid}_{tid}_{day}")
                                model.Add(excess >= sum(c["var"] * c["length"] for c in daily) - _mx)
                                obj.append(excess * _w)
                deferred_soft_builders.append(_build_mp)
        elif code == "free_period_after_lab":
            rec_periods = max(0, int(params.get("periods", 1)))
            if rec_periods > 0:
                t_scope = [scope_ref] if scope_ref and scope_ref in teachers else list(teachers.keys())
                # Filter to teachers who actually teach/assist at least one lab in this run.
                lab_teachers = [tid for tid in t_scope if any(c["task"].get("type") == "lab" for c in choices_by_teacher.get(tid, ()))]
                if lab_teachers:
                    if mode == "strict":
                        for tid in lab_teachers:
                            for day in range(1, 7):
                                d_choices = choices_by_teacher_day.get((tid, day), ())
                                labs_d = [c for c in d_choices if c["task"].get("type") == "lab"]
                                if not labs_d:
                                    continue
                                labs_by_end: dict[int, list[dict[str, Any]]] = defaultdict(list)
                                for lb in labs_d:
                                    labs_by_end[lb["period"] + lb["length"] - 1].append(lb)
                                for lb_end, end_labs in labs_by_end.items():
                                    rec_end = lb_end + rec_periods
                                    lab_idx_set = {lb["taskIndex"] for lb in end_labs}
                                    after_vars = [ot["var"] for ot in d_choices if ot["taskIndex"] not in lab_idx_set and ot["period"] <= rec_end and (ot["period"] + ot["length"] - 1) >= lb_end + 1]
                                    if after_vars:
                                        lab_sum = sum(lb["var"] for lb in end_labs)
                                        # Since teacher cannot have overlapping classes in same recovery slot, handle per recovery period cleanly
                                        for ot_v in after_vars:
                                            if assump is not None:
                                                model.Add(lab_sum + ot_v <= 1).OnlyEnforceIf(assump)
                                            else:
                                                model.Add(lab_sum + ot_v <= 1)
                    elif mode == "preferred":
                        def _build_fpl(obj, _lt=lab_teachers, _rp=rec_periods, _rid=rid, _w=weight):
                            for tid in _lt:
                                for day in range(1, 7):
                                    d_choices = choices_by_teacher_day.get((tid, day), ())
                                    labs_d = [c for c in d_choices if c["task"].get("type") == "lab"]
                                    if not labs_d:
                                        continue
                                    labs_by_end: dict[int, list[dict[str, Any]]] = defaultdict(list)
                                    for lb in labs_d:
                                        labs_by_end[lb["period"] + lb["length"] - 1].append(lb)
                                    for lb_end, end_labs in labs_by_end.items():
                                        rec_end = lb_end + _rp
                                        lab_idx_set = {lb["taskIndex"] for lb in end_labs}
                                        after_vars = [ot["var"] for ot in d_choices if ot["taskIndex"] not in lab_idx_set and ot["period"] <= rec_end and (ot["period"] + ot["length"] - 1) >= lb_end + 1]
                                        if after_vars:
                                            has_lab = model.NewBoolVar(f"fpl_l_{_rid}_{tid}_{day}_{lb_end}")
                                            has_aft = model.NewBoolVar(f"fpl_a_{_rid}_{tid}_{day}_{lb_end}")
                                            both = model.NewBoolVar(f"fpl_b_{_rid}_{tid}_{day}_{lb_end}")
                                            model.AddMaxEquality(has_lab, [lb["var"] for lb in end_labs])
                                            model.AddMaxEquality(has_aft, after_vars)
                                            model.Add(both >= has_lab + has_aft - 1)
                                            obj.append(both * _w)
                        deferred_soft_builders.append(_build_fpl)
        elif code == "max_sections_in_labs":
            mx = int(params.get("max", 100))
            max_p = max((int(c.get("periodsPerDay", 6)) for c in classes.values()), default=6)
            if mode == "strict":
                for day in range(1, 7):
                    for period in range(1, max_p + 1):
                        lab_hits = lab_choices_by_day_period.get((day, period), ())
                        if len(lab_hits) > mx:
                            if assump is not None:
                                model.Add(sum(lab_hits) <= mx).OnlyEnforceIf(assump)
                            else:
                                model.Add(sum(lab_hits) <= mx)
            elif mode == "preferred":
                def _build_msl(obj, _mx=mx, _mp=max_p, _rid=rid, _w=weight):
                    for day in range(1, 7):
                        for period in range(1, _mp + 1):
                            lab_hits = lab_choices_by_day_period.get((day, period), ())
                            if len(lab_hits) > _mx:
                                excess = model.NewIntVar(0, len(lab_hits), f"labmax_excess_{_rid}_{day}_{period}")
                                model.Add(excess >= sum(lab_hits) - _mx)
                                obj.append(excess * _w)
                deferred_soft_builders.append(_build_msl)
        elif code == "elective_then_lab_forbidden":
            t_ids = [str(x) for x in (params.get("teacher_ids") or ([scope_ref] if scope_ref else []))]
            for tid in t_ids:
                for day in range(1, 7):
                    d_choices = choices_by_teacher_day.get((tid, day), ())
                    electives_d = [c for c in d_choices if c["task"].get("type") == "elective"]
                    labs_d = [c for c in d_choices if c["task"].get("type") == "lab"]
                    for el in electives_d:
                        el_end = el["period"] + el["length"] - 1
                        for lb in labs_d:
                            if lb["period"] == el_end + 1:
                                if mode == "strict" and assump is not None:
                                    model.Add(el["var"] + lb["var"] <= 1).OnlyEnforceIf(assump)
                                elif mode == "strict":
                                    model.Add(el["var"] + lb["var"] <= 1)
                                elif mode == "preferred":
                                    both = model.NewBoolVar(f"el_lab_{rid}_{day}_{el['period']}")
                                    model.Add(both >= el["var"] + lb["var"] - 1)
                                    soft_terms.append(both * weight)
        elif code == "no_back_to_back":
            t_scope = [scope_ref] if scope_ref and scope_ref in teachers else list(teachers.keys())
            days_allowed = int(params.get("days_allowed", 0))
            max_p = max((int(c.get("periodsPerDay", 6)) for c in classes.values()), default=6)
            if mode == "strict":
                for tid in t_scope:
                    if not choices_by_teacher.get(tid):
                        continue
                    b2b_days = []
                    for day in range(1, 7):
                        d_choices = choices_by_teacher_day.get((tid, day), ())
                        if not d_choices:
                            continue
                        day_pair_hits = []
                        for p in range(1, max_p):
                            left = [c["var"] for c in d_choices if c["period"] <= p < c["period"] + c["length"]]
                            right = [c["var"] for c in d_choices if c["period"] <= p + 1 < c["period"] + c["length"]]
                            if left and right:
                                b1 = model.NewBoolVar(f"b2b_l_{rid}_{tid}_{day}_{p}")
                                b2 = model.NewBoolVar(f"b2b_r_{rid}_{tid}_{day}_{p}")
                                pair = model.NewBoolVar(f"b2b_p_{rid}_{tid}_{day}_{p}")
                                model.AddMaxEquality(b1, left)
                                model.AddMaxEquality(b2, right)
                                model.Add(pair >= b1 + b2 - 1)
                                day_pair_hits.append(pair)
                        if day_pair_hits:
                            dvar = model.NewBoolVar(f"b2b_d_{rid}_{tid}_{day}")
                            model.AddMaxEquality(dvar, day_pair_hits)
                            b2b_days.append(dvar)
                    if b2b_days:
                        if assump is not None:
                            model.Add(sum(b2b_days) <= days_allowed).OnlyEnforceIf(assump)
                        else:
                            model.Add(sum(b2b_days) <= days_allowed)
            elif mode == "preferred":
                def _build_b2b(obj, _ts=t_scope, _da=days_allowed, _mp=max_p, _rid=rid, _w=weight):
                    for tid in _ts:
                        if not choices_by_teacher.get(tid):
                            continue
                        b2b_days = []
                        for day in range(1, 7):
                            d_choices = choices_by_teacher_day.get((tid, day), ())
                            if not d_choices:
                                continue
                            day_pair_hits = []
                            for p in range(1, _mp):
                                left = [c["var"] for c in d_choices if c["period"] <= p < c["period"] + c["length"]]
                                right = [c["var"] for c in d_choices if c["period"] <= p + 1 < c["period"] + c["length"]]
                                if left and right:
                                    b1 = model.NewBoolVar(f"b2b_l_{_rid}_{tid}_{day}_{p}")
                                    b2 = model.NewBoolVar(f"b2b_r_{_rid}_{tid}_{day}_{p}")
                                    pair = model.NewBoolVar(f"b2b_p_{_rid}_{tid}_{day}_{p}")
                                    model.AddMaxEquality(b1, left)
                                    model.AddMaxEquality(b2, right)
                                    model.Add(pair >= b1 + b2 - 1)
                                    day_pair_hits.append(pair)
                            if day_pair_hits:
                                dvar = model.NewBoolVar(f"b2b_d_{_rid}_{tid}_{day}")
                                model.AddMaxEquality(dvar, day_pair_hits)
                                b2b_days.append(dvar)
                        if b2b_days:
                            excess = model.NewIntVar(0, 6, f"b2b_ex_{_rid}_{tid}")
                            model.Add(excess >= sum(b2b_days) - _da)
                            obj.append(excess * _w)
                deferred_soft_builders.append(_build_b2b)
        elif code == "subject_once_per_day":
            by_csd: dict[tuple[str, str, int], list[Any]] = defaultdict(list)
            for ti, cands in by_task.items():
                if not cands or cands[0]["task"].get("type") in ("lab", "continuous"):
                    continue
                t = cands[0]["task"]
                sid = str(t.get("subjectId") or t.get("subjectCode") or t.get("subjectName") or "")
                for cid in t["classIds"]:
                    for day in {c["day"] for c in cands}:
                        by_csd[(cid, sid, day)].extend(c["var"] for c in cands if c["day"] == day)
            if mode == "strict":
                for (cid, sid, day), vars_list in by_csd.items():
                    if len(vars_list) > 1:
                        if assump is not None:
                            model.Add(sum(vars_list) <= 1).OnlyEnforceIf(assump)
                        else:
                            model.Add(sum(vars_list) <= 1)
            elif mode == "preferred":
                def _build_sopd(obj, _b=by_csd, _rid=rid, _w=weight):
                    for (cid, sid, day), vars_list in _b.items():
                        if len(vars_list) > 1:
                            excess = model.NewIntVar(0, len(vars_list), f"once_{_rid}_{cid}_{day}")
                            model.Add(excess >= sum(vars_list) - 1)
                            obj.append(excess * _w)
                deferred_soft_builders.append(_build_sopd)
        elif code == "avoid_gaps" and mode == "preferred":
            t_scope = [scope_ref] if scope_ref and scope_ref in teachers else list(teachers.keys())
            max_p = max((int(c.get("periodsPerDay", 6)) for c in classes.values()), default=6)
            def _build_ag(obj, _ts=t_scope, _mp=max_p, _rid=rid, _w=weight):
                for tid in _ts:
                    for day in range(1, 7):
                        d_choices = choices_by_teacher_day.get((tid, day), ())
                        if not d_choices:
                            continue
                        occ = []
                        for p in range(1, _mp + 1):
                            cov = [c["var"] for c in d_choices if c["period"] <= p < c["period"] + c["length"]]
                            b = model.NewBoolVar(f"rg_{_rid}_{tid}_{day}_{p}")
                            model.Add(sum(cov) == b)
                            occ.append(b)
                        for idx in range(1, len(occ) - 1):
                            bf = model.NewBoolVar(f"rgb_{_rid}_{tid}_{day}_{idx}")
                            af = model.NewBoolVar(f"rga_{_rid}_{tid}_{day}_{idx}")
                            gp = model.NewBoolVar(f"rgg_{_rid}_{tid}_{day}_{idx}")
                            model.AddMaxEquality(bf, occ[:idx])
                            model.AddMaxEquality(af, occ[idx + 1:])
                            model.Add(gp <= bf); model.Add(gp <= af); model.Add(gp + occ[idx] <= 1); model.Add(gp >= bf + af - occ[idx] - 1)
                            obj.append(gp * _w)
            deferred_soft_builders.append(_build_ag)

    # Return the most useful teacher-capacity explanation before CP-SAT's
    # generic infeasible result where the reason is directly measurable.
    for tid, teacher in teachers.items():
        teacher_tasks=[t for t in payload.tasks if t.get("type") != "lab" and tid in [str(x) for x in t.get("teacherIds", [])]]
        required = sum(int(t.get("periodCount", 1)) for t in teacher_tasks)
        available = len({slot for slot in windows.get(tid, set()) if (tid,slot[0],slot[1]) not in blocked_teachers})
        fixed_first = sum(1 for t in payload.tasks if tid in [str(x) for x in t.get("teacherIds", [])] and int(t.get("fixedPeriod", 0) or 0) == 1)
        published_first = sum(1 for blocked_tid, _, period in blocked_teachers if tid == blocked_tid and period == 1)
        # Optional lab second-person candidates may be present in `teachers`
        # even when the selected timetable does not assign them any work.
        # Existing first periods cannot make an unused candidate infeasible.

    def build_soft_objective():
        obj = list(soft_terms)
        for builder in deferred_soft_builders:
            builder(obj)
        obj.extend(variable * (1000000 if payload.tasks[index].get("type") == "lab" else 100000) for index, variable in unplaced_vars.items())
        consecutive_weight = int(payload.weights.get("maxConsecutive", 0))
        if consecutive_weight or gap_weight:
            max_period = max((int(c.get("periodsPerDay", 6)) for c in classes.values()), default=6)
            for tid, teacher in teachers.items():
                if not choices_by_teacher.get(tid):
                    continue
                for day in range(1, 7):
                    d_choices = choices_by_teacher_day.get((tid, day), ())
                    occupied = []
                    for period in range(1, max_period + 1):
                        covering = [c["var"] for c in d_choices if c["period"] <= period < c["period"] + c["length"]]
                        busy = model.NewBoolVar(f"busy_{tid}_{day}_{period}")
                        model.Add(sum(covering) == busy)
                        occupied.append(busy)
                    if consecutive_weight:
                        for start in range(max(0, len(occupied) - 3)):
                            violation = model.NewBoolVar(f"consecutive_{tid}_{day}_{start}")
                            model.Add(violation >= sum(occupied[start:start + 4]) - 3)
                            obj.append(violation * consecutive_weight)
                    if gap_weight:
                        for index in range(1, len(occupied) - 1):
                            before = model.NewBoolVar(f"before_{tid}_{day}_{index}")
                            after = model.NewBoolVar(f"after_{tid}_{day}_{index}")
                            model.AddMaxEquality(before, occupied[:index])
                            model.AddMaxEquality(after, occupied[index + 1:])
                            gap = model.NewBoolVar(f"gap_{tid}_{day}_{index}")
                            model.Add(gap <= before); model.Add(gap <= after); model.Add(gap + occupied[index] <= 1)
                            model.Add(gap >= before + after - occupied[index] - 1)
                            obj.append(gap * gap_weight)
        if gap_weight:
            for class_id, cls in classes.items():
                max_period = int(cls.get("periodsPerDay", 6))
                class_days = set(int(d) for d in cls.get("days", [1, 2, 3, 4, 5, 6]))
                morning_end = min(max_period, int(cls.get("lunchAfter", 3)))
                for day in sorted(class_days):
                    occupied = []
                    for period in range(1, max_period + 1):
                        covering = [c["var"] for c in choices if class_id in c["task"]["classIds"] and c["day"] == day and c["period"] <= period < c["period"] + c["length"]]
                        busy = model.NewBoolVar(f"class_busy_{class_id}_{day}_{period}")
                        if covering:
                            model.AddMaxEquality(busy, covering)
                        else:
                            model.Add(busy == 0)
                        occupied.append(busy)
                        if period <= morning_end:
                            obj.append((1 - busy) * gap_weight)
                    for index in range(1, len(occupied) - 1):
                        before = model.NewBoolVar(f"class_before_{class_id}_{day}_{index}")
                        after = model.NewBoolVar(f"class_after_{class_id}_{day}_{index}")
                        model.AddMaxEquality(before, occupied[:index])
                        model.AddMaxEquality(after, occupied[index + 1:])
                        gap = model.NewBoolVar(f"class_gap_{class_id}_{day}_{index}")
                        model.Add(gap <= before); model.Add(gap <= after); model.Add(gap + occupied[index] <= 1)
                        model.Add(gap >= before + after - occupied[index] - 1)
                        obj.append(gap * gap_weight)
        fairness_weight = int(payload.weights.get("firstPeriodFairness", 0))
        if first_counts and fairness_weight:
            high = model.NewIntVar(0, len(choices), "first_period_high")
            low = model.NewIntVar(0, len(choices), "first_period_low")
            model.AddMaxEquality(high, first_counts); model.AddMinEquality(low, first_counts)
            obj.append((high - low) * fairness_weight)
        weight_stability = int(payload.weights.get("stability", 5))
        previous = {(str(x.get("taskKey")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.previous}
        for c in choices:
            key = str(c["task"].get("key", c["task"].get("subjectId", "")))
            if previous and not any(k == key and d == c["day"] and p == c["period"] for k, d, p in previous):
                obj.append(c["var"] * weight_stability)
        repeat_weight = int(payload.weights.get("sameSubjectPerDay", 3))
        if repeat_weight:
            subject_days = defaultdict(list)
            for task_index, candidates in by_task.items():
                if not candidates:
                    continue
                task = candidates[0]["task"]
                if str(task.get("type") or "").lower() in NON_SUBJECT_TYPES:
                    continue
                subject_id = _subject_key(task, task_index)
                for class_id in task["classIds"]:
                    for day in {c["day"] for c in candidates}:
                        day_choices = [c["var"] for c in candidates if c["day"] == day]
                        present = model.NewBoolVar(f"present_{task_index}_{class_id}_{day}")
                        model.Add(present == sum(day_choices))
                        subject_days[(class_id, subject_id, day)].append((task_index, present))
            for key, occurrences in subject_days.items():
                for i, (left_task, left) in enumerate(occurrences):
                    for right_task, right in occurrences[i + 1:]:
                        if left_task == right_task:
                            continue
                        repeat = model.NewBoolVar(f"repeat_{left_task}_{right_task}_{key[2]}")
                        model.Add(repeat >= left + right - 1)
                        obj.append(repeat * repeat_weight)
        return obj

    # The coordinator exposes a Thorough 5 minute budget. Keep that budget
    # intact here; the former 120 second cap silently shortened it.
    total_budget = max(1, min(int(payload.timeLimitSeconds), 300))
    solver_stages: list[dict[str, Any]] = []
    solver = cp_model.CpSolver()
    solver.parameters.random_seed = int(payload.randomSeed)
    solver.parameters.num_search_workers = 1 if _use_assumptions else min(4, max(1, (os.cpu_count() or 2)))
    saved_selected: list[dict[str, Any]] | None = None
    saved_objective = 0
    objective: list[Any] = []

    stage1_vars = [
        c["var"] for c in choices
        if c["task"].get("type") in ("lab", "elective", "special", "library", "counselling")
    ]
    stage1_unplaced = [
        v for ti, v in unplaced_vars.items()
        if payload.tasks[ti].get("type") in ("lab", "elective", "special", "library", "counselling")
    ]
    has_soft = bool(
        soft_terms
        or deferred_soft_builders
        or int(payload.weights.get("maxConsecutive", 0))
        or int(payload.weights.get("teacherGaps", 0))
        or int(payload.weights.get("firstPeriodFairness", 0))
        or int(payload.weights.get("sameSubjectPerDay", 3))
        or payload.previous
    )

    if _trial_rules:
        # Build the timetable model only once, then test each Strict rule by
        # removing its assumption literal. Preferred trials keep a real penalty
        # for breaking that rule; Ignored is measured only after Preferred helps.
        # Trials only measure how many classes can be placed. Soft preferences
        # are left out: they are defined on auxiliary variables that always
        # have a consistent value, so they cannot change whether a placement
        # exists, but they made every cloned trial model far larger.
        def _unplaced_weight(task_index: int) -> int:
            task = payload.tasks[task_index]
            return 10000 * max(1, int(task.get("periodCount") or 1)) * (3 if str(task.get("type") or "").lower() == "lab" else 1)
        base_objective = [variable * _unplaced_weight(index) for index, variable in unplaced_vars.items()]
        rule_terms={key:(1-model.GetBoolVarFromProtoIndex(index))*int(assumption_rules[key].get("weight",50))
                    for index,key in assumption_index_to_rule.items()}
        model.Minimize(sum(base_objective)+sum(rule_terms.values()))
        baseline_keys={str(key) for key in payload.diagnosticBaselineKeys}
        all_strict_keys=list(dict.fromkeys(assumption_index_to_rule.values()))
        priority=[str(key) for key in payload.diagnosticPriorityRuleIds]
        if "room_count_rule" in all_strict_keys:priority.append("room_count_rule")
        strict_keys=sorted(all_strict_keys,key=lambda key:(priority.index(key) if key in priority else len(priority),all_strict_keys.index(key)))
        selected_keys=set(str(key) for key in payload.diagnosticRuleIds)
        if selected_keys:strict_keys=[key for key in strict_keys if key in selected_keys]
        analysis_deadline=started+max(1.0,min(20.0,float(payload.diagnosticTimeLimitSeconds or 20)))
        control: dict[str, Any] = {"remaining": None, "hints": [], "computed": False}
        control_lock = threading.Lock()
        def _sections_for_keys(keys: set[str]) -> list[str]:
            sections = set()
            for task in payload.tasks:
                if str(task.get("key")) not in keys:
                    continue
                sections.update(str(classes[str(class_id)].get("name")) for class_id in task.get("classIds", []) if str(class_id) in classes)
            return sorted(sections)
        def _ensure_control() -> None:
            with control_lock:
                if control["computed"]:
                    return
                control["computed"] = True
                res = _run_partial_trial(set(), True, use_hints=False)
                if res.get("status") == "feasible":
                    control["remaining"] = res["remaining"]
                    control["hints"] = res["hints"]
        def _run_complete_probe(relaxed_keys: set[str]) -> tuple[str, dict[str, Any] | None]:
            remaining_time = analysis_deadline - time.monotonic()
            if remaining_time <= 0.05 or not relaxed_keys:
                return ("skip", None)
            probe_model = model.Clone()
            probe_model.ClearAssumptions()
            probe_model.ClearObjective()
            for index, key in assumption_index_to_rule.items():
                if key not in relaxed_keys:
                    probe_model.Add(probe_model.GetBoolVarFromProtoIndex(index) == 1)
            for var in unplaced_vars.values():
                probe_model.Add(probe_model.GetBoolVarFromProtoIndex(var.Index()) == 0)
            probe_solver = cp_model.CpSolver()
            probe_solver.parameters.max_time_in_seconds = max(0.05, min(1.8, remaining_time))
            probe_solver.parameters.num_search_workers = min(2, max(1, os.cpu_count() or 1))
            probe_solver.parameters.random_seed = int(payload.randomSeed)
            t0 = time.monotonic()
            p_status = probe_solver.Solve(probe_model)
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            if p_status in (cp_model.FEASIBLE, cp_model.OPTIMAL):
                freed_keys = set(baseline_keys) if baseline_keys else {str(t.get("key")) for t in payload.tasks}
                return ("feasible", {"classesFreed": len(freed_keys), "unplacedCount": 0, "elapsedMs": elapsed_ms, "status": "feasible", "sections": _sections_for_keys(freed_keys), "complete": True})
            return ("infeasible" if p_status == cp_model.INFEASIBLE else "unknown", None)
        def _run_partial_trial(relaxed_keys: set[str], penalize: bool, use_hints: bool = True) -> dict[str, Any]:
            remaining_time = analysis_deadline - time.monotonic()
            if remaining_time <= 0.02:
                return {"classesFreed": 0, "unplacedCount": len(payload.tasks), "elapsedMs": 0, "status": "not_checked", "sections": []}
            trial_model = model.Clone()
            trial_model.ClearAssumptions()
            for index, key in assumption_index_to_rule.items():
                if key not in relaxed_keys:
                    trial_model.Add(trial_model.GetBoolVarFromProtoIndex(index) == 1)
            if not penalize:
                objective = trial_model.Proto().objective
                for index, key in assumption_index_to_rule.items():
                    if key not in relaxed_keys:
                        continue
                    weight = int(assumption_rules[key].get("weight", 50))
                    for position, var_index in enumerate(list(objective.vars)):
                        if int(var_index) == int(index):
                            objective.coeffs[position] += weight
                            objective.offset -= weight
                            break
                for position in range(len(objective.vars) - 1, -1, -1):
                    if int(objective.coeffs[position]) == 0:
                        del objective.vars[position]
                        del objective.coeffs[position]
            if use_hints and control["hints"]:
                trial_model.ClearHints()
                for var_index, value in control["hints"]:
                    trial_model.AddHint(trial_model.GetBoolVarFromProtoIndex(var_index), value)
            trial_solver = cp_model.CpSolver()
            trial_solver.parameters.max_time_in_seconds = max(0.05, min(2.0, remaining_time))
            trial_solver.parameters.num_search_workers = min(2, max(1, os.cpu_count() or 1))
            trial_solver.parameters.random_seed = int(payload.randomSeed)
            trial_started = time.monotonic()
            trial_status = trial_solver.Solve(trial_model)
            elapsed_ms = int((time.monotonic() - trial_started) * 1000)
            if trial_status not in (cp_model.FEASIBLE, cp_model.OPTIMAL):
                return {"classesFreed": 0, "unplacedCount": len(payload.tasks), "elapsedMs": elapsed_ms, "status": "timeout" if trial_status == cp_model.UNKNOWN else "infeasible", "sections": []}
            remaining = {str(payload.tasks[index].get("key")) for index, var in unplaced_vars.items() if trial_solver.BooleanValue(trial_model.GetBoolVarFromProtoIndex(var.Index()))}
            if control["remaining"] is not None:
                freed = control["remaining"] - remaining
                freed_count = max(0, len(control["remaining"]) - len(remaining))
            else:
                freed = baseline_keys - remaining if baseline_keys else set()
                freed_count = len(freed) if baseline_keys else max(0, len(payload.tasks) - len(remaining))
            result = {"classesFreed": freed_count, "unplacedCount": len(remaining), "elapsedMs": elapsed_ms, "status": "feasible", "sections": _sections_for_keys(freed), "remaining": remaining}
            result["hints"] = [(c["var"].Index(), int(trial_solver.BooleanValue(trial_model.GetBoolVarFromProtoIndex(c["var"].Index())))) for c in choices] + [(var.Index(), int(trial_solver.BooleanValue(trial_model.GetBoolVarFromProtoIndex(var.Index())))) for var in unplaced_vars.values()]
            return result
        def run_trial(relaxed_keys: set[str], penalize: bool, use_hints: bool = True, skip_complete_probe: bool = False) -> dict[str, Any]:
            if relaxed_keys and not skip_complete_probe:
                probe_state, complete = _run_complete_probe(relaxed_keys)
                if complete is not None:
                    return complete
                _ensure_control()
                res = _run_partial_trial(relaxed_keys, penalize, use_hints=use_hints)
                res["probeState"] = probe_state
                return res
            _ensure_control()
            return _run_partial_trial(relaxed_keys, penalize, use_hints=use_hints)
        def test_one(key: str) -> dict[str, Any]:
            preferred = run_trial({key}, True)
            if preferred.get("complete"):
                # Ignored is a strict relaxation of Preferred; if Preferred places 100%, Ignored does too.
                ignored = {"classesFreed": preferred["classesFreed"], "elapsedMs": 0, "status": "feasible"}
            else:
                ignored = run_trial({key}, False, skip_complete_probe=(preferred.get("probeState") == "infeasible")) if time.monotonic() < analysis_deadline else {"classesFreed": 0, "elapsedMs": 0, "status": "not_checked"}
            return {"id": key, "title": assumption_rules[key].get("label", key), **{k: v for k, v in preferred.items() if k not in ("remaining", "hints", "complete", "probeState")}, "ignoredFreed": ignored.get("classesFreed", 0), "ignoredElapsedMs": ignored.get("elapsedMs", 0), "ignoredStatus": ignored.get("status"), "facts": assumption_rules[key].get("facts"), "controlUnplaced": len(control["remaining"]) if control["remaining"] is not None else None}
        with ThreadPoolExecutor(max_workers=min(4, max(1, len(strict_keys)))) as executor:
            trials = list(executor.map(test_one, strict_keys))
        productive=[item for item in trials if item["classesFreed"]>0 or item["ignoredFreed"]>0]
        all_checked=all(item.get("status")!="not_checked" and item.get("ignoredStatus")!="not_checked" for item in trials)
        if not productive and all_checked and not any(item.get("status")=="timeout" or item.get("ignoredStatus")=="timeout" for item in trials) and len(strict_keys)>1:
            pair_keys=strict_keys[:3]
            for left_index,left in enumerate(pair_keys):
                for right in pair_keys[left_index+1:]:
                    if analysis_deadline-time.monotonic()<4:break
                    preferred=run_trial({left,right},True)
                    if preferred.get("classesFreed",0)>0:
                        ignored={"classesFreed":preferred["classesFreed"],"elapsedMs":0,"status":"feasible"} if preferred.get("complete") else run_trial({left,right},False)
                        trials.append({"id":f"pair:{left}|{right}","title":f"{assumption_rules[left]['label']} + {assumption_rules[right]['label']}",**{k:v for k,v in preferred.items() if k not in ("remaining","hints","complete")},"ignoredFreed":ignored.get("classesFreed",0),"ignoredElapsedMs":ignored.get("elapsedMs",0),"ignoredStatus":ignored.get("status")})
                if analysis_deadline-time.monotonic()<4:break
            productive=[item for item in trials if item["classesFreed"]>0 or item["ignoredFreed"]>0]
        checked_keys={item["id"] for item in trials if not str(item["id"]).startswith("pair:") and item.get("status")!="not_checked" and item.get("ignoredStatus")!="not_checked"}
        unchecked=[key for key in all_strict_keys if key not in checked_keys]
        return {"status":"ok","tested":len(checked_keys),"totalStrictRules":len(all_strict_keys),"productive":len(productive),"timedOut":sum(1 for item in trials if item.get("status")=="timeout" or item.get("ignoredStatus")=="timeout"),"analysisIncomplete":bool(unchecked),"uncheckedRuleIds":unchecked,"trials":trials,"solveTimeMs":int((time.monotonic()-started)*1000)}

    # Staged solve:
    # Stage 1: solve labs, electives, and special periods on a clean standalone submodel,
    # then feed their placements as warm-start hints into the full model.
    if total_budget >= 4 and stage1_vars and len(stage1_vars) < len(choices):
        s1_start = time.monotonic()
        s1_model = cp_model.CpModel()
        s1_vars: dict[int, list[tuple[dict[str, Any], Any]]] = {}
        s1_claims = defaultdict(list)
        s1_unplaced = []
        for c in choices:
            ctype = str(c["task"].get("type", "theory")).lower()
            if ctype not in ("lab", "elective", "special", "library", "counselling"):
                continue
            ti = c["taskIndex"]
            v = s1_model.NewBoolVar(f"s1_{ti}_{len(s1_vars.get(ti, []))}")
            s1_vars.setdefault(ti, []).append((c, v))
            for person in c["task"]["teacherIds"] + c["task"]["secondPersonIds"]:
                for p in range(c["period"], c["period"] + c["length"]):
                    s1_claims[("person", person, c["day"], p)].append(v)
                if ctype == "lab":
                    s1_claims[("faculty_lab_day", person, c["day"], 0)].append(v)
            for rid in c.get("labRoomIds", []):
                for p in range(c["period"], c["period"] + c["length"]):
                    s1_claims[("room", rid, c["day"], p)].append(v)
            for cid in c["task"]["classIds"]:
                for p in range(c["period"], c["period"] + c["length"]):
                    if ctype != "elective" and not c["task"].get("electiveBlockId"):
                        s1_claims[("class", cid, c["day"], p)].append(v)
                if ctype == "lab" and not c["task"].get("electiveBlockId"):
                    s1_claims[("class_lab_day", cid, c["day"], 0)].append(v)
        for ti, items in s1_vars.items():
            u = s1_model.NewBoolVar(f"s1_u_{ti}")
            s1_model.AddExactlyOne([v for _, v in items] + [u])
            s1_unplaced.append(u)
            prior = previous_by_key.get(str(items[0][0]["task"].get("key", "")))
            if prior:
                for candidate, variable in items:
                    s1_model.AddHint(variable, int((candidate["day"], candidate["period"]) == prior))
                s1_model.AddHint(u, 0)
        for vlist in s1_claims.values():
            if len(vlist) > 1:
                s1_model.AddAtMostOne(vlist)
        # Keep aligned electives synchronized inside Stage 1 so hints match Stage 2
        s1_aligned = defaultdict(list)
        for ti, items in s1_vars.items():
            akey = items[0][0]["task"].get("alignmentKey")
            if akey:
                s1_aligned[akey].append(ti)
        for t_indices in s1_aligned.values():
            if len(t_indices) < 2:
                continue
            ref = t_indices[0]
            pos = {(c["day"], c["period"]) for c, _ in s1_vars[ref]}
            for oth in t_indices[1:]:
                pos |= {(c["day"], c["period"]) for c, _ in s1_vars[oth]}
                for d_pos, p_pos in pos:
                    lvars = [v for c, v in s1_vars[ref] if c["day"] == d_pos and c["period"] == p_pos]
                    rvars = [v for c, v in s1_vars[oth] if c["day"] == d_pos and c["period"] == p_pos]
                    s1_model.Add(sum(lvars) == sum(rvars))
        s1_model.Minimize(sum(s1_unplaced))
        s1_solver = cp_model.CpSolver()
        s1_solver.parameters.max_time_in_seconds = max(0.5, min(2.0, total_budget * 0.15))
        s1_solver.parameters.random_seed = int(payload.randomSeed)
        s1_status = s1_solver.Solve(s1_model)
        solver_stages.append({
            "stage": "labs_electives_specials",
            "status": "ok" if s1_status in (cp_model.OPTIMAL, cp_model.FEASIBLE) else "timeout",
            "elapsedMs": int((time.monotonic() - s1_start) * 1000),
        })
        if s1_status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            model.ClearHints()
            for items in s1_vars.values():
                for cand, sv in items:
                    model.AddHint(cand["var"], 1 if s1_solver.BooleanValue(sv) else 0)
            for task_index, candidates in by_task.items():
                if not candidates or candidates[0]["task"].get("type") in ("lab", "elective", "special", "library", "counselling"):
                    continue
                prior = previous_by_key.get(str(candidates[0]["task"].get("key", "")))
                if prior:
                    for candidate in candidates:
                        model.AddHint(candidate["var"], int((candidate["day"], candidate["period"]) == prior))
                    model.AddHint(unplaced_vars[task_index], 0)

    # Stage 2: pure-CSP 100%-placement pass (zero unplaced objective/LP overhead),
    # followed by Stage 3 preference optimization when feasible!
    if total_budget >= 4 and len(choices) > 40 and has_soft and not _use_assumptions:
        # Keep a pre-constrained clone so if 100% placement fails/times out we can
        # isolate the exact few unplaced classes in a 3s partial solve instead of
        # reporting all classes as unplaced.
        partial_model = model.Clone() if not _require_complete else None
        for v in unplaced_vars.values():
            model.Add(v == 0)
        s2_start = time.monotonic()
        rem2 = max(1.0, min(total_budget * 0.85, total_budget - (time.monotonic() - started)))
        solver.parameters.max_time_in_seconds = rem2
        status = solver.Solve(model)
        s2_unplaced = 0 if status in (cp_model.OPTIMAL, cp_model.FEASIBLE) else -1
        solver_stages.append({
            "stage": "theory_full_placement",
            "status": "ok" if status in (cp_model.OPTIMAL, cp_model.FEASIBLE) else ("timeout" if status == cp_model.UNKNOWN else "infeasible"),
            "elapsedMs": int((time.monotonic() - s2_start) * 1000),
        })
        if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE) and partial_model is not None:
            p_start = time.monotonic()
            p_terms = []
            for ti, v in unplaced_vars.items():
                t = payload.tasks[ti]
                t_len = max(1, int(t.get("periodCount") or 1))
                w = t_len * (3 if str(t.get("type") or "").lower() == "lab" else 1)
                p_terms.append(partial_model.GetBoolVarFromProtoIndex(v.Index()) * w)
            if p_terms:
                partial_model.Minimize(sum(p_terms))
            p_solver = cp_model.CpSolver()
            p_solver.parameters.max_time_in_seconds = 3.0
            p_solver.parameters.num_search_workers = min(4, max(1, os.cpu_count() or 1))
            p_solver.parameters.random_seed = int(payload.randomSeed)
            p_status = p_solver.Solve(partial_model)
            solver_stages.append({
                "stage": "partial_isolation",
                "status": "ok" if p_status in (cp_model.OPTIMAL, cp_model.FEASIBLE) else "none",
                "elapsedMs": int((time.monotonic() - p_start) * 1000),
            })
            if p_status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
                saved_selected = [c for c in choices if p_solver.BooleanValue(partial_model.GetBoolVarFromProtoIndex(c["var"].Index()))]
                status = cp_model.FEASIBLE
        elif status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            saved_selected = [c for c in choices if solver.BooleanValue(c["var"])]
            model.ClearHints()
            for c in choices:
                model.AddHint(c["var"], 1 if solver.BooleanValue(c["var"]) else 0)
            # Stage 3: attach soft preferences now and polish with remaining budget while keeping 0 unplaced!
            rem3 = max(0.0, total_budget - (time.monotonic() - started))
            rem3 = min(rem3, max(2.0, total_budget * 0.25))  # a full timetable exists; polish briefly, do not burn the whole budget
            if rem3 >= 1.0:
                s3_start = time.monotonic()
                objective = build_soft_objective()
                if objective:
                    model.Minimize(sum(objective))
                    solver.parameters.max_time_in_seconds = rem3
                    s3_status = solver.Solve(model)
                    solver_stages.append({
                        "stage": "improve_preferences",
                        "status": "ok" if s3_status in (cp_model.OPTIMAL, cp_model.FEASIBLE) else "kept_stage2",
                        "elapsedMs": int((time.monotonic() - s3_start) * 1000),
                    })
                    if s3_status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
                        status = s3_status
                        saved_selected = [c for c in choices if solver.BooleanValue(c["var"])]
                        saved_objective = int(solver.ObjectiveValue())
    else:
        s2_start = time.monotonic()
        objective = build_soft_objective()
        if objective and not _diagnostic_only:
            model.Minimize(sum(objective))
        solver.parameters.max_time_in_seconds = max(1.0, total_budget - (time.monotonic() - started))
        status = solver.Solve(model)
        solver_stages.append({
            "stage": "single_pass_solve",
            "status": "ok" if status in (cp_model.OPTIMAL, cp_model.FEASIBLE) else ("timeout" if status == cp_model.UNKNOWN else "infeasible"),
            "elapsedMs": int((time.monotonic() - s2_start) * 1000),
        })
    elapsed = int((time.monotonic() - started) * 1000)
    if saved_selected is not None and status == cp_model.UNKNOWN:
        status = cp_model.FEASIBLE
    if status==cp_model.UNKNOWN:
        return {"status":"timeout","explanation":"The solver reached its time limit before it could find a schedule. Widen teacher availability or try again.","solveTimeMs":elapsed,"events":[],"solverStages":solver_stages,"roomCount":room_eval}
    if status not in (cp_model.OPTIMAL,cp_model.FEASIBLE):
        conflicts=[]
        suggestions=[]
        if _diagnostic_only and status == cp_model.INFEASIBLE and not assumption_rules:
            return {"status":"infeasible","explanation":"No complete timetable fits the fixed resource and availability data.","solveTimeMs":elapsed,"conflictingRules":[],"diagnosis":{"status":"data_conflict","conflictingRules":[],"minimalCore":True}}
        if status == cp_model.INFEASIBLE and assumption_rules and _use_assumptions:
            core = list(solver.SufficientAssumptionsForInfeasibility())
            shrink_deadline = time.monotonic() + (2.0 if _diagnostic_only else 10.0)
            index = 0
            while index < len(core) and time.monotonic() < shrink_deadline:
                trial_core = core[:index] + core[index + 1:]
                model.ClearAssumptions()
                literals = [model.GetBoolVarFromProtoIndex(value) if value >= 0 else model.GetBoolVarFromProtoIndex(-value - 1).Not() for value in trial_core]
                model.AddAssumptions(literals)
                probe = cp_model.CpSolver()
                probe.parameters.max_time_in_seconds = max(0.05, min(0.5, shrink_deadline - time.monotonic()))
                probe.parameters.num_search_workers = 1
                probe_status = probe.Solve(model)
                if probe_status == cp_model.INFEASIBLE:
                    core = trial_core
                else:
                    index += 1
            model.ClearAssumptions()
            literals = [model.GetBoolVarFromProtoIndex(value) if value >= 0 else model.GetBoolVarFromProtoIndex(-value - 1).Not() for value in core]
            model.AddAssumptions(literals)
            core_keys = {assumption_index_to_rule.get(int(value) if int(value) >= 0 else -int(value) - 1) for value in core}
            conflicts = [assumption_rules[key] for key in core_keys if key in assumption_rules]
            if not _diagnostic_only:
                conflicts = conflicts[:5]
            if _diagnostic_only:
                return {"status":"infeasible","explanation":"A complete timetable conflicts with the listed strict rules and fixed input data.","solveTimeMs":elapsed,"conflictingRules":conflicts,"diagnosis":{"status":"rule_conflict" if conflicts else "data_conflict","conflictingRules":conflicts,"minimalCore":index >= len(core)}}
            for rule in conflicts:
                for relaxation in rule.get("relaxations", []):
                    if relaxation.get("kind") == "raise_limit":
                        item = dict(relaxation)
                        trial = payload.model_copy(deep=True, update={"bestEffort": False, "diagnose": False, "timeLimitSeconds": min(2, max(1, payload.timeLimitSeconds))})
                        teacher_rows = [dict(row) for row in trial.teachers]
                        for teacher in teacher_rows:
                            if str(teacher.get("id")) == str(item.get("teacherId")):
                                teacher["firstPeriodLimit"] = int(item.get("to", int(teacher.get("firstPeriodLimit", 0)) + 1))
                                teacher["firstHourRule"] = {**(teacher.get("firstHourRule") or {}), "mode": "strict", "key": rule["id"], "label": rule["label"], "relaxations": []}
                        trial.teachers = teacher_rows
                        verified = solve(trial)
                        if verified.get("status") == "feasible" and not verified.get("notPlaced"):
                            item.update({"ruleId": rule["id"], "description": f"Raise {rule['label']} from {item.get('from')} to {item.get('to')}.", "verified": True,
                                         "verificationTimeMs": verified.get("solveTimeMs", 0), "cost": {"preferredRulesWorsened": 0, "affectedTeachers": [rule.get("teacherId")]}})
                            suggestions.append(item)
                    elif relaxation.get("kind") == "make_preferred":
                        item = dict(relaxation)
                        trial = payload.model_copy(deep=True, update={"bestEffort": False, "diagnose": False, "timeLimitSeconds": min(2, max(1, payload.timeLimitSeconds))})
                        snaps = []
                        for sr in trial.ruleSnapshot:
                            sr_id = str(sr.get("id") or sr.get("rule_code") or "")
                            if sr_id == str(rule["id"]):
                                snaps.append({**sr, "mode": "preferred", "weight": max(50, int(sr.get("weight") or 50))})
                            else:
                                snaps.append(sr)
                        trial.ruleSnapshot = snaps
                        verified = solve(trial)
                        if verified.get("status") == "feasible" and not verified.get("notPlaced"):
                            item.update({"ruleId": rule["id"], "description": f"Switch '{rule['label']}' from Strict to Preferred.", "verified": True,
                                         "verificationTimeMs": verified.get("solveTimeMs", 0), "cost": {"preferredRulesWorsened": 1, "affectedTeachers": [rule.get("teacherId")] if rule.get("teacherId") else []}})
                            suggestions.append(item)
            if payload.bestEffort and conflicts:
                relaxed = payload.model_copy(update={"bestEffort": False})
                mutable = relaxed.model_dump()
                relaxed_teachers = []
                for teacher in mutable.get("teachers", []):
                    copied = dict(teacher)
                    rule = copied.get("firstHourRule")
                    if rule and any(row.get("teacherId") == str(copied.get("id")) for row in conflicts):
                        copied["firstHourRule"] = {**rule, "mode": "preferred", "weight": max(100000, int(rule.get("weight", 1000)))}
                    relaxed_teachers.append(copied)
                mutable["teachers"] = relaxed_teachers
                mutable["ruleSnapshot"] = [
                    {**sr, "mode": "preferred", "weight": max(1000, int(sr.get("weight") or 50))}
                    if str(sr.get("id") or "") in core_keys or str(sr.get("rule_code") or "") in core_keys
                    else sr
                    for sr in mutable.get("ruleSnapshot", [])
                ]
                fixed_rows = []
                for fixed in mutable.get("fixedEvents", []):
                    copied = dict(fixed)
                    if f"fixed:{fixed.get('key')}" in core_keys:
                        previous_rule = copied.get("rule") or {"key": f"fixed:{fixed.get('key')}", "label": copied.get("label", f"Fixed placement {fixed.get('key')}"), "relaxations": []}
                        copied["rule"] = {**previous_rule, "mode": "preferred", "weight": max(100000, int(previous_rule.get("weight", 1000)))}
                    fixed_rows.append(copied)
                mutable["fixedEvents"] = fixed_rows
                result = solve(SolveRequest(**mutable))
                result["bestEffort"] = True
                result["originalRulesKept"] = True
                broken = list(result.get("preferredBroken") or [])
                if result.get("status") == "feasible":
                    teacher_first = defaultdict(int)
                    for event in result.get("events", []):
                        if int(event.get("period", 0)) == 1 and event.get("type") == "theory":
                            for teacher_id in event.get("teacherIds", []):
                                teacher_first[str(teacher_id)] += 1
                    limits = {str(row.get("id")): int(row.get("firstPeriodLimit", 0)) for row in payload.teachers}
                    for rule in conflicts:
                        teacher_id = str(rule.get("teacherId")) if rule.get("teacherId") is not None else None
                        if teacher_id is not None and teacher_id in limits and teacher_first[teacher_id] > limits[teacher_id]:
                            broken.append({**rule, "actual": teacher_first[teacher_id], "limit": limits[teacher_id]})
                        elif rule["id"].startswith("fixed:"):
                            key = rule["id"].split(":", 1)[1]
                            fixed = next((row for row in payload.fixedEvents if str(row.get("key")) == key), None)
                            event = next((row for row in result.get("events", []) if str(row.get("key")) == key), None)
                            if fixed and event and (event["day"], event["period"]) != (int(fixed["day"]), int(fixed["period"])):
                                broken.append(rule)
                result["brokenRules"] = broken
                result["diagnosis"] = {"conflictingRules": conflicts, "suggestions": suggestions}
                result["solveTimeMs"] += elapsed
                return result
        # Probe a one-room increase without applying it. If it produces a full
        # schedule, expose the precise periods for coordinator approval.
        if not payload.roomCapacityOverrides and room_eval.get("plannedRooms", 0) > 0:
            probe_overrides = {f"{slot['day']}:{slot['period']}": 1 for slot in room_eval.get("perPeriod", [])}
            probe_payload = payload.model_copy(deep=True, update={
                "roomCapacityOverrides": probe_overrides,
                "bestEffort": False,
                "diagnose": False,
                "timeLimitSeconds": min(3, max(1, payload.timeLimitSeconds)),
            })
            probe_result = solve(probe_payload)
            if probe_result.get("status") == "feasible" and not probe_result.get("notPlaced"):
                used_extra_slots = set()
                for event in probe_result.get("events", []):
                    if str(event.get("type", "theory")).lower() == "lab" or event.get("outsideClassroom"):
                        continue
                    for period in range(int(event.get("period", 0)), int(event.get("period", 0)) + int(event.get("periodCount", 1))):
                        key = f"{event.get('day')}:{period}"
                        sections = {str(x) for x in event.get("classIds", [])}
                        other_sections = {
                            str(cid)
                            for other in probe_result.get("events", [])
                            if int(other.get("day", 0)) == int(event.get("day", 0))
                            and int(other.get("period", 0)) <= period < int(other.get("period", 0)) + int(other.get("periodCount", 1))
                            and str(other.get("type", "theory")).lower() != "lab"
                            and not other.get("outsideClassroom")
                            for cid in other.get("classIds", [])
                        }
                        if len(sections | other_sections) > int(room_eval.get("plannedRooms", 0)):
                            used_extra_slots.add(key)
                if used_extra_slots:
                    narrow_probe = payload.model_copy(deep=True, update={
                        "roomCapacityOverrides": {key: 1 for key in sorted(used_extra_slots)},
                        "bestEffort": False,
                        "diagnose": False,
                        "timeLimitSeconds": min(3, max(1, payload.timeLimitSeconds)),
                    })
                    verified = solve(narrow_probe)
                    if verified.get("status") == "feasible" and not verified.get("notPlaced"):
                        labels = []
                        for key in sorted(used_extra_slots):
                            day, period = (int(part) for part in key.split(":"))
                            labels.append(f"{DAY_NAMES.get(day, f'Day {day}')} Period {period}")
                        suggestions.append({
                            "id": "room-capacity-periods",
                            "kind": "increase_room_capacity",
                            "description": "Allow one additional room at " + ", ".join(labels) + ".",
                            "periods": sorted(used_extra_slots),
                            "roomCapacityOverrides": {key: 1 for key in sorted(used_extra_slots)},
                            "verified": True,
                            "cost": {"affectedTeachers": []},
                        })
        return {"status":"infeasible","explanation":"No timetable satisfies the configured class, teacher, lab, room-capacity, and availability constraints. Review the listed rules and suggestions, then retry.","solveTimeMs":elapsed,"events":[],"solverStages":solver_stages,"roomCount":room_eval,"conflictingRules":conflicts,"suggestions":suggestions}
    selected=saved_selected if saved_selected is not None else [candidate for candidate in choices if solver.BooleanValue(candidate["var"])]
    placed_task_indices={c["taskIndex"] for c in selected}
    assigned_rooms={}
    occupied_rooms=defaultdict(set)
    for room_id,day,period in blocked_rooms:occupied_rooms[room_id].add((day,period))
    last_room_by_class={}
    prior_room_by_task={str(x.get("taskKey")):str(x.get("roomId")) for x in payload.previous if x.get("roomId")}
    room_change_weight=int(payload.weights.get("fewerRoomChanges",0))
    postprocess_unplaced=set()
    for candidate in sorted((c for c in selected if c.get("allowedRoomIds")),key=lambda c:(c["day"],c["period"],str(c["task"].get("key")))):
        preferred=[]
        task_key=str(candidate["task"].get("key", ""))
        if room_change_weight and task_key in prior_room_by_task:
            preferred.append(prior_room_by_task[task_key])
        if room_change_weight:
            preferred.extend(last_room_by_class[cid] for cid in candidate["task"]["classIds"] if cid in last_room_by_class)
        order=list(dict.fromkeys(preferred+[rid for rid in candidate["allowedRoomIds"] if rid not in preferred]))
        room=next((rid for rid in order if all((candidate["day"],p) not in occupied_rooms[rid] for p in range(candidate["period"],candidate["period"]+candidate["length"]))),None)
        if room is None:
            postprocess_unplaced.add(candidate["taskIndex"])
            continue
        assigned_rooms[id(candidate)]=room
        for class_id in candidate["task"]["classIds"]:last_room_by_class[class_id]=room
        for p in range(candidate["period"],candidate["period"]+candidate["length"]): occupied_rooms[room].add((candidate["day"],p))
    events=[]
    for candidate in selected:
        if candidate["taskIndex"] in postprocess_unplaced:
            continue
        task=candidate["task"]
        events.append({"key":task.get("key"),"classIds":task["classIds"],"subjectId":task.get("subjectId"),"subjectName":task.get("subjectName"),"type":task.get("type","theory"),"teacherIds":task["teacherIds"],"secondPersonIds":task["secondPersonIds"],"day":candidate["day"],"period":candidate["period"],"periodCount":candidate["length"],"labVenueId":candidate["venueId"],"labRoomIds":candidate.get("labRoomIds",[]),"roomId":candidate.get("roomId") or assigned_rooms.get(id(candidate)),"batchSize":task.get("batchSize"),"alignmentKey":task.get("alignmentKey"),"electiveBlockId":task.get("electiveBlockId"),"electiveBlockName":task.get("electiveBlockName"),"electiveBlockCode":task.get("electiveBlockCode"),"electiveCourseCode":task.get("electiveCourseCode"),"outsideClassroom":bool(task.get("outsideClassroom"))})
    not_placed=[]
    for task_index,variable in unplaced_vars.items():
        if task_index not in placed_task_indices or task_index in postprocess_unplaced:
            task=payload.tasks[task_index]
            names=[room_by_id.get(str(room_id),{}).get("name",str(room_id)) for room_id in task.get("roomIds",[])]
            task_sections=[classes.get(str(cid),{}) for cid in task.get("classIds",[]) if str(cid) in classes]
            cls=task_sections[0] if task_sections else {}
            working_days=set(int(day) for day in cls.get("days",[1,2,3,4,5,6]))
            for section in task_sections[1:]:
                working_days.intersection_update(int(day) for day in section.get("days",[1,2,3,4,5,6]))
            working_days=sorted(working_days)
            length=int(task.get("periodCount",1) or 1)
            team_free={}
            for tid in task.get("teacherIds",[]):
                teacher=teachers.get(str(tid),{})
                free=[]
                for day in working_days:
                    settings=section_settings(cls,payload.years)
                    segments=period_segments(settings,day)
                    for start in allowed_block_starts(task,day,length):
                        end=start+length-1
                        segment_index=next((index for index,segment in enumerate(segments,1) if start in segment and end in segment),0)
                        if segment_index and all((day,p) in windows.get(str(tid),set()) and (str(tid),day,p) not in blocked_teachers for p in range(start,end+1)):
                            free.append({"day":day,"halfDay":f"segment {segment_index}","startPeriod":start,"endPeriod":end})
                team_free[str(tid)]={"name":teacher.get("name",str(tid)),"freeHalfDays":free}
            common=set((x["day"],x["halfDay"],x["startPeriod"]) for x in next(iter(team_free.values()),{}).get("freeHalfDays",[]))
            for info in list(team_free.values())[1:]:common &= {(x["day"],x["halfDay"],x["startPeriod"]) for x in info["freeHalfDays"]}
            structural_starts={day for day in working_days if allowed_block_starts(task,day,length,apply_lab_rules=False)}
            permitted_starts={day for day in working_days if allowed_block_starts(task,day,length)}
            if task_index in postprocess_unplaced:
                reason="No assigned classroom was available for this placement after resolving overlapping room assignments."
                conflict_reason="room_capacity"
            elif task.get("type") in ("lab","continuous") and not structural_starts:
                segment_summary=[]
                for section in task_sections:
                    settings=section_settings(section,payload.years)
                    lengths=sorted({len(segment) for day in working_days for segment in period_segments(settings,day)})
                    segment_summary.append(f"{section.get('name',section.get('id'))}: {', '.join(map(str,lengths)) or 'none'}")
                name=task.get("subjectName") or task.get("subjectCode") or "Block"
                reason=f"{name} for {', '.join(section.get('name',str(section.get('id'))) for section in task_sections)} needs {length} consecutive periods, but no single working segment is long enough. Segment lengths: {'; '.join(segment_summary)}. Change periods per day, lunch position, or excluded breaks in the timetable grid settings."
                conflict_reason="block_segment_too_short"
            elif task.get("type")=="lab" and structural_starts and not permitted_starts:
                rules=", ".join(str(rule.get("title") or "Allowed lab starts") for rule in active_lab_start_rules) or "Allowed lab starts"
                name=task.get("subjectName") or task.get("subjectCode") or "Lab"
                reason=f"{name} for {', '.join(section.get('name',str(section.get('id'))) for section in task_sections)} has no start allowed by {rules}. Change Allowed lab starts in Rules and checks."
                conflict_reason="lab_start_rule"
            elif task.get("type") != "lab":
                name=task.get("subjectName") or task.get("subjectCode") or "Assignment"
                reason=f"{name} could not fit its {length}-period block into an available teacher, room, and section slot. Check the timetable grid settings, teacher availability, and room assignments."
                conflict_reason="schedule_capacity"
            elif not names:
                reason="No lab is assigned to this course."
                conflict_reason="no_free_lab"
            elif not common:
                reason="No common slot: the required teachers have no shared free half-day."
                conflict_reason="no_common_slot"
            else:
                name=task.get("subjectName") or task.get("subjectCode") or "Lab"
                reason=f"{name} has no free {length}-period slot in the teachers' common working segments ({', '.join(names)}). Check the timetable grid settings, teacher availability, and lab assignments."
                conflict_reason="no_free_lab"
            suggestions=["rooms","schedule_window"] if conflict_reason=="room_capacity" else ["timings","assistant"] if conflict_reason=="no_common_slot" else ["assistant","lab"] if task.get("type")=="lab" else ["availability","weekly_limit"]
            not_placed.append({"key":task.get("key"),"subjectName":task.get("subjectName"),"subjectCode":task.get("subjectCode"),"classIds":task.get("classIds",[]),"sectionNames":[classes.get(str(cid),{}).get("name",str(cid)) for cid in task.get("classIds",[])],"teacherIds":task.get("teacherIds",[]),"teachers":list(team_free.values()),"freeHalfDays":team_free,"commonHalfDays":[{"day":day,"halfDay":half,"startPeriod":start} for day,half,start in sorted(common)],"reasonCode":conflict_reason,"reason":reason,"suggestions":suggestions})
    rule_report = check_schedule(payload.model_dump(), events, require_complete_grid=(not not_placed))
    result = {
        "status": "feasible",
        "solveTimeMs": elapsed,
        "events": events,
        "notPlaced": not_placed,
        "dataProblems": precheck_data_problems,
        "labPrecheck": payload.labPrecheck,
        "labTeamPrecheck": payload.labTeamPrecheck,
        "objective": saved_objective if saved_selected is not None else (int(solver.ObjectiveValue()) if objective else 0),
        "precheck": run_precheck(payload.model_dump()),
        "roomCount": room_eval,
        "solverStages": solver_stages,
        "ruleReport": rule_report,
        "strictMet": rule_report["strictMet"],
        "preferredMet": rule_report["preferredMet"],
        "preferredBroken": rule_report["preferredBroken"],
        "brokenRules": rule_report["hardViolations"] + rule_report["preferredBroken"],
    }
    return result


def _structured_failure(payload: SolveRequest, result: dict[str, Any], *, diagnose: bool) -> dict[str, Any]:
    """Attach actionable rule/data rows to every failed or partial result."""
    not_placed=list(result.get("notPlaced") or [])
    if not not_placed and result.get("status") in ("infeasible","timeout"):
        for index,task in enumerate(payload.tasks):
            not_placed.append({"key":str(task.get("key") or f"task-{index}"),"subjectName":task.get("subjectName") or task.get("subjectCode") or "Unplaced assignment","subjectCode":task.get("subjectCode"),"classIds":task.get("classIds") or [],"sectionNames":[next((str(section.get("name") or section.get("id")) for section in payload.classes if str(section.get("id"))==str(cid)),str(cid)) for cid in task.get("classIds") or []],"teacherIds":task.get("teacherIds") or [],"reasonCode":"schedule_capacity","reason":result.get("explanation") or "No legal placement was found."})
    if not not_placed and not result.get("ruleReport",{}).get("hardViolations"):
        return result

    strict_trials={}
    trial_report={"tested":0,"totalStrictRules":0,"analysisIncomplete":False,"uncheckedRuleIds":[],"solveTimeMs":0,"timedOut":0}
    baseline_keys=list(dict.fromkeys(str(item.get("key")) for item in not_placed if item.get("key")))
    if result.get("status") in ("infeasible","timeout") and not baseline_keys:
        baseline_keys=[str(task.get("key") or f"task-{index}") for index,task in enumerate(payload.tasks)]
    diagnosis_started=time.monotonic()
    has_rule_instances=bool(payload.ruleSnapshot or any((teacher.get("firstHourRule") or {}).get("mode","strict")=="strict" for teacher in payload.teachers) or any((event.get("rule") or {}).get("mode","strict")=="strict" for event in payload.fixedEvents))
    if diagnose and has_rule_instances and baseline_keys:
        priority_rules=[str(item.get("id") or item.get("ruleId")) for item in (result.get("conflictingRules") or result.get("diagnosis",{}).get("conflictingRules") or []) if item.get("id") or item.get("ruleId")]
        diag_cap=min(12.0,max(9.0,float(payload.timeLimitSeconds or 20)*0.5))
        trial_payload=payload.model_copy(deep=True,update={"bestEffort":False,"diagnose":False,"timeLimitSeconds":2,"diagnosticTimeLimitSeconds":diag_cap,"diagnosticPriorityRuleIds":priority_rules,"diagnosticBaselineKeys":baseline_keys})
        try:
            trials=_solve_impl(trial_payload,_use_assumptions=True,_trial_rules=True)
            strict_trials={str(item.get("id")):item for item in trials.get("trials",[]) if item.get("id")}
            trial_report=trials
        except Exception as error:
            result.setdefault("diagnosis",{})["trialError"]=str(error)
    trial_ms=int(trial_report.get("solveTimeMs") or ((time.monotonic()-diagnosis_started)*1000 if strict_trials else 0))

    conflicts=[]
    for rule_id,item in strict_trials.items():
        preferred=int(item.get("classesFreed") or 0)
        ignored=int(item.get("ignoredFreed") or 0)
        if preferred<=0 and ignored<=0:
            continue
        facts=item.get("facts") or {}
        conflicts.append({"id":rule_id,"label":item.get("title") or rule_id,"mode":"strict","currentMode":"strict","canIgnore":True,"facts":facts.get("message"),"numbers":{k:v for k,v in facts.items() if k!="message"} or None,"message":f"Preferred frees {preferred} class{'es' if preferred!=1 else ''}."+(f" Ignored frees {ignored}." if ignored!=preferred else "")+(f" {facts['message']}" if facts.get("message") else ""),"placesIfPreferred":preferred,"placesIfIgnored":ignored,"affectedCount":max(preferred,ignored),"blocksClasses":item.get("sections") or [],"sections":item.get("sections") or [],"preferredElapsedMs":item.get("elapsedMs"),"ignoredElapsedMs":item.get("ignoredElapsedMs"),"suggested":False})
    conflicts.sort(key=lambda item:max(item["placesIfPreferred"],item["placesIfIgnored"]),reverse=True)
    if conflicts:
        conflicts[0]["suggested"]=True
    if conflicts and result.get("status")=="infeasible":
        result["suggestions"]=[{"id":item["id"],"ruleId":item["id"],"description":f"Switch '{item['label']}' to Preferred; this trial places {item['placesIfPreferred']} more class(es).","verified":item["placesIfPreferred"]>0,"verificationTimeMs":item.get("preferredElapsedMs") or 0,"cost":{"preferredRulesWorsened":1,"affectedTeachers":[]}} for item in conflicts if item["placesIfPreferred"]>0]

    data_problems=list(result.get("dataProblems") or [])
    def add_data(problem:dict[str,Any])->None:
        key=(str(problem.get("id") or ""),str(problem.get("message") or ""))
        if not any((str(row.get("id") or ""),str(row.get("message") or ""))==key for row in data_problems):
            data_problems.append(problem)
    limiting_rules=[item for item in conflicts if item.get("facts") and max(item["placesIfPreferred"],item["placesIfIgnored"])>0]
    for item in limiting_rules:
        add_data({"id":f"rule-limit:{item['id']}","label":f"Strict rule \"{item['label']}\" is limiting this run","message":f"{item['facts']} Switching it to Preferred places {item['placesIfPreferred']} more class{'es' if item['placesIfPreferred']!=1 else ''}; Ignored places {item['placesIfIgnored']} more.","fixAction":"rules_checks","ruleId":item["id"]})
    limiting_text=" ".join(f"Strict rule \"{item['label']}\" is limiting this: {item['facts']}" for item in limiting_rules)
    precheck=result.get("precheck") or run_precheck(payload.model_dump())
    for check in precheck.get("checks",[]):
        if check.get("code") not in ("block_start_fit","room_count_rule"):
            continue
        if check.get("code")=="block_start_fit":
            for index,item in enumerate(check.get("items",[]),1):
                if item.get("ok") is False:add_data({"id":f"block-start-{index}","label":item.get("subjectName") or item.get("course") or "Block cannot fit its segment","message":item.get("message") or "This block does not fit inside a working segment.","fixAction":"timetable_grid"})
        elif check.get("code")=="room_count_rule":
            room_eval=result.get("roomCount") or precheck.get("roomCount") or {}
            if not room_eval.get("physicalOk",True):
                add_data({"id":"physical-room-capacity","label":"Assigned classrooms have insufficient physical capacity","message":room_eval.get("message") or "The assigned classrooms cannot hold the weekly classroom load.","fixAction":"rooms_labs"})
            elif room_eval.get("ok") is False and any(p.get("code")=="room_capacity_shortfall" for p in (room_eval.get("problems") or [])):
                add_data({"id":"room-plan-shortfall","label":f"Room plan {room_eval.get('planLabel','n - 2')} is too small","message":room_eval.get("message") or "Switch room plan to Use all assigned rooms.","fixAction":"room_plan","suggestedRoomPlan":"all_assigned_rooms"})

    teacher_names={str(item.get("id")):str(item.get("name") or item.get("fullName") or item.get("id")) for item in payload.teachers}
    room_names={str(item.get("id")):str(item.get("name") or item.get("label") or item.get("id")) for item in payload.rooms}
    task_by_key={str(item.get("key")):item for item in payload.tasks}
    section_names={str(item.get("id")):str(item.get("name") or item.get("id")) for item in payload.classes}
    for task in payload.tasks:
        if str(task.get("type") or "").lower()=="lab" and task.get("requiresAssistant",True) and not task.get("secondPersonOptions") and len(task.get("teacherIds") or [])<2:
            course=str(task.get("subjectName") or task.get("subjectCode") or "Lab")
            add_data({"id":f"lab-team:{task.get('key') or course}","label":f"{course} has no complete teaching team","message":f"{course} requires a main teacher and at least one assistant. Assign the lab team in the HOD sheet.","fixAction":"hod_sheet","taskKey":task.get("key")})
    grouped={}
    for issue in not_placed:
        code=str(issue.get("reasonCode") or "schedule_capacity")
        task=task_by_key.get(str(issue.get("key")),{})
        course=str(issue.get("subjectName") or task.get("subjectName") or issue.get("subjectCode") or "Assignment")
        sections=[str(name) for name in issue.get("sectionNames",[]) if name] or [section_names.get(str(cid),str(cid)) for cid in task.get("classIds",[]) if cid]
        teachers=[str(row.get("name") or row.get("id")) for row in issue.get("teachers",[]) if isinstance(row,dict) and (row.get("name") or row.get("id"))]
        if not teachers:teachers=[teacher_names.get(str(tid),str(tid)) for tid in issue.get("teacherIds",[]) or task.get("teacherIds",[]) if str(tid) in teacher_names]
        rooms=[room_names.get(str(rid),str(rid)) for rid in (task.get("roomIds") or [])]
        slots=issue.get("commonHalfDays") or issue.get("freeHalfDays") or []
        slot_names=[]
        if isinstance(slots,list):
            for slot in slots:
                if isinstance(slot,dict):slot_names.append(f"day {slot.get('day')} P{slot.get('startPeriod',slot.get('period','?'))}")
        message=str(issue.get("reason") or result.get("explanation") or "No legal slot remains for this assignment.")
        if limiting_text and str(task.get("type") or "").lower()=="lab":
            message=f"{message} {limiting_text}"
        if code=="lab_start_rule":
            rule_names=[str(rule.get("title") or rule.get("rule_code") or "Allowed lab starts") for rule in payload.ruleSnapshot if str(rule.get("evaluator_key") or rule.get("rule_code") or "")=="lab_start_slots" and str(rule.get("mode") or "strict")=="strict"]
            rule_suffix=f" Strict start rule(s): {', '.join(rule_names)}." if rule_names else ""
            add_data({"id":f"lab-start-slots:{issue.get('key') or course}","label":f"{course} has no legal start under the configured lab-start rule","message":f"Course: {course}. Sections: {', '.join(sections) or 'unknown'}. Teachers: {', '.join(teachers) or 'unknown'}. Assigned lab rooms: {', '.join(rooms) or 'none'}. {message}{rule_suffix}","fixAction":"rules_checks","taskKey":issue.get("key"),"sections":sections,"teachers":teachers,"rooms":rooms})
            group_key=(code,course);grouped.setdefault(group_key,{"causeId":code,"label":course,"classes":[]})["classes"].append({"key":issue.get("key"),"subject":course,"sections":sections,"message":message})
            continue
        details=[f"Course: {course}."]
        if sections:details.append(f"Sections: {', '.join(sections)}.")
        if teachers:details.append(f"Teachers: {', '.join(dict.fromkeys(teachers))}.")
        if rooms:details.append(f"Assigned lab/room venues: {', '.join(dict.fromkeys(rooms))}.")
        if slot_names:details.append(f"Candidate shared starts: {', '.join(dict.fromkeys(slot_names))}.")
        fix="rooms_labs" if code in ("no_free_lab","room_capacity") else "hod_sheet" if code in ("no_common_slot","lab_team") else "timetable_grid" if code=="block_segment_too_short" else "hod_sheet"
        label={"no_free_lab":"Lab room or legal lab start is unavailable","no_common_slot":"Assigned lab teachers have no shared start","block_segment_too_short":"Block is longer than every working segment","room_capacity":"Assigned classroom slots are full","schedule_capacity":"Assignment has no available teacher, room, and section slot"}.get(code,"Assignment needs a data review")
        add_data({"id":f"{code}:{issue.get('key') or course}","label":label,"message":" ".join(details+[message]),"fixAction":fix,"taskKey":issue.get("key"),"sections":sections,"teachers":teachers,"rooms":rooms,"candidateStarts":slot_names})
        group_key=(code,label)
        grouped.setdefault(group_key,{"causeId":code,"label":label,"classes":[]})["classes"].append({"key":issue.get("key"),"subject":course,"sections":sections,"message":message})

    hard_violations=(result.get("ruleReport") or {}).get("hardViolations") or []
    for index,issue in enumerate(hard_violations,1):
        add_data({"id":f"hard-conflict-{index}","label":issue.get("label") or "Hard timetable constraint","message":issue.get("message") or "A physical resource or exact-period constraint prevents this placement. Hard constraints cannot be relaxed.","fixAction":"hod_sheet"})
    fixed_tasks=[task for task in payload.tasks if task.get("fixedDay") and task.get("fixedPeriod")]
    for left_index,left in enumerate(fixed_tasks):
        left_teachers={str(value) for value in left.get("teacherIds",[])+left.get("secondPersonIds",[])}
        left_rooms={str(value) for value in left.get("roomIds",[])}
        left_classes={str(value) for value in left.get("classIds",[])}
        for right in fixed_tasks[left_index+1:]:
            if int(left.get("fixedDay"))!=int(right.get("fixedDay")):continue
            left_start=int(left.get("fixedPeriod"));right_start=int(right.get("fixedPeriod"))
            left_periods=set(range(left_start,left_start+max(1,int(left.get("periodCount",1)))))
            right_periods=set(range(right_start,right_start+max(1,int(right.get("periodCount",1)))))
            overlap=left_periods&right_periods
            if not overlap:continue
            right_teachers={str(value) for value in right.get("teacherIds",[])+right.get("secondPersonIds",[])}
            right_rooms={str(value) for value in right.get("roomIds",[])}
            common_teacher=left_teachers&right_teachers;common_room=left_rooms&right_rooms;common_class=left_classes&{str(value) for value in right.get("classIds",[])}
            if not (common_teacher or common_room or common_class):continue
            day=int(left.get("fixedDay"));periods=', '.join(f"P{period}" for period in sorted(overlap))
            causes=[]
            if common_teacher:causes.append(f"teacher(s) {', '.join(teacher_names.get(tid,tid) for tid in sorted(common_teacher))} are assigned in two places")
            if common_room:causes.append(f"room(s) {', '.join(room_names.get(rid,rid) for rid in sorted(common_room))} are assigned in two places")
            if common_class:causes.append(f"section(s) {', '.join(section_names.get(cid,cid) for cid in sorted(common_class))} are assigned in two places")
            add_data({"id":f"hard-fixed-collision:{left.get('key')}:{right.get('key')}","label":"Fixed placements collide on a hard resource","message":f"{left.get('subjectName') or left.get('key')} and {right.get('subjectName') or right.get('key')} overlap on day {day} {periods}: {'; '.join(causes)}. Hard collisions cannot be relaxed; change one fixed placement in the HOD sheet.","fixAction":"hod_sheet"})
    fixed_room_slots={}
    for task in fixed_tasks:
        if str(task.get("type") or "theory").lower() in ("lab","library","counselling","special") or task.get("outsideClassroom"):
            continue
        years={int(section.get("year")) for section in payload.classes if str(section.get("id")) in {str(cid) for cid in task.get("classIds",[])} and section.get("year") is not None}
        year=next(iter(years),0)
        for period in range(int(task.get("fixedPeriod")),int(task.get("fixedPeriod"))+max(1,int(task.get("periodCount",1)))):
            fixed_room_slots.setdefault((year,int(task.get("fixedDay")),period),[]).append(task)
    for (year,day,period),entries in fixed_room_slots.items():
        if len(entries)<2:continue
        active=[]
        for room in payload.rooms:
            if room.get("active",True) is False or str(room.get("type",room.get("room_type","classroom"))).lower() not in ("classroom","class_room"):continue
            room_years={int(value) for value in (room.get("years") or ([room.get("year")] if room.get("year") is not None else [])) if value is not None}
            if not room_years or year in room_years or (payload.roomPoolSettings or {}).get("allowBorrow",(payload.roomPoolSettings or {}).get("allow_borrow",True)) is not False:active.append(room)
        if len(entries)>len(active):
            names=[str(task.get("subjectName") or task.get("subjectCode") or task.get("key")) for task in entries]
            sections=sorted({section_names.get(str(cid),str(cid)) for task in entries for cid in task.get("classIds",[])})
            add_data({"id":f"hard-room-collision:{year}:{day}:{period}","label":"Fixed classroom placements exceed physical room capacity","message":f"{', '.join(names)} in {', '.join(sections)} require {len(entries)} simultaneous classrooms on day {day} P{period}, but only {len(active)} eligible physical classroom(s) are assigned. Hard room capacity cannot be relaxed; change a fixed placement or assign another classroom.","fixAction":"rooms_labs","sections":sections})
    if not conflicts and not data_problems:
        add_data({"id":"unresolved-scheduling-data","label":"No Strict-rule change improved this run","message":"No single Strict rule relaxation placed an unplaced class. Review the listed teacher availability, lab room assignments, assigned classrooms, and timetable grid data.","fixAction":"hod_sheet"})

    if payload.bestEffort:
        mutable=payload.model_dump()
        mutable["bestEffort"]=False;mutable["diagnose"]=False
        mutable["ruleSnapshot"]=[{**rule,"mode":"preferred","weight":max(100000,int(rule.get("weight") or 50))} if str(rule.get("mode") or "strict")=="strict" and rule.get("hard") is not True else rule for rule in mutable.get("ruleSnapshot",[])]
        for teacher in mutable.get("teachers",[]):
            if teacher.get("firstHourRule") and str(teacher["firstHourRule"].get("mode") or "strict")=="strict":teacher["firstHourRule"]={**teacher["firstHourRule"],"mode":"preferred","weight":max(100000,int(teacher["firstHourRule"].get("weight") or 1000))}
        for event in mutable.get("fixedEvents",[]):
            if event.get("rule") and str(event["rule"].get("mode") or "strict")=="strict":event["rule"]={**event["rule"],"mode":"preferred","weight":max(100000,int(event["rule"].get("weight") or 1000))}
        best=_solve_impl(SolveRequest(**mutable))
        if best.get("status")=="feasible":
            best["bestEffort"]=True;best["originalRulesKept"]=True
            best["bestEffortAvailable"]=True
            best["notPlacedGrouped"]=result.get("notPlacedGrouped",[])
            best["conflictingRules"]=conflicts;best["dataProblems"]=data_problems
            best["diagnosis"]={**(best.get("diagnosis") or {}),"status":"rule_conflict" if conflicts else "data_problem","conflictingRules":conflicts,"dataProblems":data_problems,"testedStrictRules":len(strict_trials),"diagnosisTimeMs":trial_ms}
            return best

    result["notPlaced"]=not_placed
    result["unplacedCount"]=len(not_placed)
    result["notPlacedGrouped"]=[{**value,"count":len(value["classes"])} for value in grouped.values()]
    result["conflictingRules"]=conflicts
    result["dataProblems"]=data_problems
    result["bestEffortAvailable"]=True
    pair_rows=[item for item in conflicts if str(item.get("id","")).startswith("pair:")]
    pair_rule_count=len({part for item in pair_rows for part in str(item.get("id",""))[5:].split("|") if part}) or (len(pair_rows)*2)
    diagnosis_status="rule_pair_conflict" if pair_rows else "rule_conflict" if conflicts else "data_problem"
    diagnosis_message=(f"Analysis incomplete: {len(trial_report.get('uncheckedRuleIds',[]))} Strict rules not checked yet.") if trial_report.get("analysisIncomplete") else f"No single rule fixes this. These {pair_rule_count} rules together block it." if pair_rows else "No single Strict rule relaxation improved placement; review the named data problems." if not conflicts else "One or more Strict rule changes improve placement."
    result["analysisIncomplete"]=bool(trial_report.get("analysisIncomplete"))
    result["uncheckedRules"]=[{"id":key,"label":next((rule.get("title") or rule.get("label") or key for rule in payload.ruleSnapshot if str(rule.get("id") or rule.get("rule_code"))==key),key)} for key in trial_report.get("uncheckedRuleIds",[])]
    enrich_failure_with_panels(payload.model_dump(), result)
    result["diagnosis"]={**(result.get("diagnosis") or {}),"status":diagnosis_status,"message":diagnosis_message,"conflictingRules":conflicts,"dataProblems":result["dataProblems"],"decisionGroups":result.get("decisionGroups",[]),"testedStrictRules":int(trial_report.get("tested") or 0),"totalStrictRules":int(trial_report.get("totalStrictRules") or 0),"timedOut":int(trial_report.get("timedOut") or 0),"analysisIncomplete":bool(trial_report.get("analysisIncomplete")),"uncheckedRules":result["uncheckedRules"],"diagnosisTimeMs":trial_ms}
    return result


def solve(payload: SolveRequest, *, _use_assumptions: bool = False, _require_complete: bool = False, _diagnostic_only: bool = False, _trial_rules: bool = False) -> dict[str, Any]:
    result=_solve_impl(payload,_use_assumptions=_use_assumptions,_require_complete=_require_complete,_diagnostic_only=_diagnostic_only,_trial_rules=_trial_rules)
    if _trial_rules or _use_assumptions or _diagnostic_only:
        return result
    if result.get("status") in ("infeasible","timeout") or result.get("notPlaced") or (result.get("ruleReport") or {}).get("hardViolations"):
        return _structured_failure(payload,result,diagnose=True)
    return result


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/solve")
async def solve_route(payload: SolveRequest, request: Request, _auth: None = Depends(require_solver_secret)):
    if os.getenv("SOLVER_DUMP_REQUEST") == "1":
        raw_body = await request.body()
        (Path(__file__).resolve().parent / "_last_request.json").write_bytes(raw_body)
    return await run_in_threadpool(solve, payload)


@app.post("/trial-rules")
def trial_rules_route(payload: SolveRequest, _auth: None = Depends(require_solver_secret)):
    return solve(payload, _use_assumptions=True, _trial_rules=True)


@app.post("/precheck")
def precheck_route(payload: SolveRequest, _auth: None = Depends(require_solver_secret)):
    return run_precheck(payload.model_dump())


@app.post("/check")
def check_route(body: dict[str, Any], _auth: None = Depends(require_solver_secret)):
    raw = body.get("input") or {}
    events = body.get("events") or []
    room_assignments = body.get("roomAssignments")
    return check_schedule(raw, events, room_assignments=room_assignments, require_complete_grid=bool(body.get("requireCompleteGrid", True)))


@app.post("/check-row-fix")
def check_row_fix_route(body: dict[str, Any], _auth: None = Depends(require_solver_secret)):
    raw = body.get("payload") or body.get("input") or {}
    fix = body.get("fix") or {}
    if not isinstance(raw, dict) or not isinstance(fix, dict) or not fix.get("kind"):
        raise HTTPException(status_code=400, detail="payload and fix.kind are required.")
    return check_row_fix(raw, fix)


@app.post("/check-move")
def check_move_route(body: dict[str, Any], _auth: None = Depends(require_solver_secret)):
    raw = body.get("input") or {}
    events = body.get("events")
    task_key = str(body.get("taskKey", ""))
    day, period = body.get("day"), body.get("period")
    if not task_key or not isinstance(day, int) or not isinstance(period, int):
        raise HTTPException(status_code=400, detail="taskKey, day and period are required.")
    if not any(str(task.get("key")) == task_key for task in raw.get("tasks", [])):
        raise HTTPException(status_code=404, detail="Draft task was not found.")
    if isinstance(events, list):
        return simulate_and_check_move(
            raw,
            events,
            task_key,
            day,
            period,
            swap_if_occupied=bool(body.get("swapIfOccupied", True)),
            room_assignments=body.get("roomAssignments"),
        )
    raw = {**raw, "lockedCells": [*raw.get("lockedCells", []), {"taskKey": task_key, "day": day, "period": period}], "timeLimitSeconds": min(10, int(raw.get("timeLimitSeconds", 10)))}
    result = solve(SolveRequest(**raw))
    not_placed = next((item for item in result.get("notPlaced", []) if str(item.get("key")) == task_key), None)
    if result.get("status") == "feasible" and not not_placed:
        return {"allowed": True, "warnings": result.get("preferredBroken", []), "ruleReport": result.get("ruleReport"), "result": result}
    return {"allowed": False, "brokenRule": (result.get("conflictingRules") or [not_placed or {"label": "The move conflicts with a timetable constraint."}])[0], "result": result}
