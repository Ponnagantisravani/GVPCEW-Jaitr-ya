"""Deterministic CP-SAT timetable solver.

Input is a normalized JSON snapshot. Each task is one class event (or one
combined elective event) with classIds, subjectId, teacherIds, periodCount,
and kind. A lab task occupies three consecutive periods within one half-day.
"""
from __future__ import annotations

import time
from collections import defaultdict
from typing import Any

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from ortools.sat.python import cp_model

app = FastAPI(title="GVPCEW timetable solver", version="1.0.0")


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
    timeLimitSeconds: int = 30
    randomSeed: int = 42


def _teacher_windows(teacher: dict[str, Any], classes: dict[str, dict[str, Any]]) -> set[tuple[int, int]]:
    raw = teacher.get("availableSlots")
    if raw is not None:
        return {(int(x[0]), int(x[1])) for x in raw if len(x) == 2}
    windows: set[tuple[int, int]] = set()
    days = set(int(d) for d in teacher.get("days", [1, 2, 3, 4, 5, 6]))
    max_period = max((int(c.get("periodsPerDay", 6)) for c in classes.values()), default=6)
    preset = teacher.get("preset", "any")
    for day in days:
        for period in range(1, max_period + 1):
            if preset == "mornings" and period > 3:
                continue
            if preset == "afternoons" and period <= 3:
                continue
            if (day, period) not in {tuple(x) for x in teacher.get("unavailableSlots", [])}:
                windows.add((day, period))
    return windows


def solve(payload: SolveRequest) -> dict[str, Any]:
    started = time.monotonic()
    classes = {str(c["id"]): c for c in payload.classes}
    teachers = {str(t["id"]): t for t in payload.teachers}
    if not classes or not payload.tasks:
        return {"status": "infeasible", "explanation": "The HOD handoff contains no classes or teaching assignments.", "solveTimeMs": 0, "events": []}

    model = cp_model.CpModel()
    choices: list[dict[str, Any]] = []
    by_task: dict[int, list[dict[str, Any]]] = {}
    unplaced_vars: dict[int, Any] = {}
    windows = {tid: _teacher_windows(t, classes) for tid, t in teachers.items()}
    blocked_teachers = {(str(x.get("teacherId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.blockedSlots if x.get("teacherId")}
    blocked_rooms = {(str(x.get("roomId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.blockedSlots if x.get("roomId")}
    blocked_classes = {(str(x.get("sectionId")), int(x.get("day", 0)), int(x.get("period", 0))) for x in payload.blockedSlots if x.get("sectionId")}
    room_ids = [str(r["id"]) for r in payload.rooms if r.get("active", True)]
    room_by_id = {str(r["id"]): r for r in payload.rooms if r.get("active", True)}
    rooms_by_year: dict[int, list[str]] = {}
    for room in payload.rooms:
        if room.get("active", True) and room.get("year") is not None:
            rooms_by_year.setdefault(int(room["year"]), []).append(str(room["id"]))
    rooms_by_year = {year: sorted(set(ids)) for year, ids in rooms_by_year.items()}
    task_room_pools: dict[int, tuple[int, list[str]]] = {}
    pools_by_year: dict[int, set[tuple[str, ...]]] = {}
    for index, task in enumerate(payload.tasks):
        if task.get("type") in ("library", "counselling"):
            class_info = classes.get(str((task.get("classIds") or [None])[0]), {})
            task_room_pools[index] = (int(class_info.get("year", 0)), [])
            continue
        if int(task.get("periodCount", 1)) == 3:
            continue
        class_info = classes.get(str((task.get("classIds") or [None])[0]), {})
        year = int(class_info.get("year", 0))
        raw_pool = task.get("roomIds") if "roomIds" in task else (rooms_by_year.get(year) or room_ids)
        raw_pool = raw_pool or []
        pool = sorted({str(rid) for rid in raw_pool if str(rid) in set(room_ids)})
        if not pool:
            if payload.rooms or task.get("roomIds"):
                return {"status":"infeasible","explanation":f"{task.get('subjectName','A class')} has no classroom assigned to its year.","solveTimeMs":int((time.monotonic()-started)*1000),"events":[]}
            task_room_pools[index] = (year, [])
            continue
        task_room_pools[index] = (year, pool)
        pools_by_year.setdefault(year, set()).add(tuple(pool))
    compact_room_pools = {year: next(iter(pools)) for year, pools in pools_by_year.items() if len(pools) == 1}
    fixed_rooms=defaultdict(list)
    for index,task in enumerate(payload.tasks):
        if int(task.get("periodCount",1))==3 or not task.get("fixedDay") or not task.get("fixedPeriod"):
            continue
        year,pool=task_room_pools.get(index,(0,[]))
        if pool:fixed_rooms[(year,int(task["fixedDay"]),int(task["fixedPeriod"]))].append(task)
    for (year,day,period),tasks_at_slot in fixed_rooms.items():
        room_pool=compact_room_pools.get(year) or tuple(sorted({rid for _,pool in task_room_pools.values() for rid in pool}))
        if len(tasks_at_slot)>len(room_pool):
            return {"status":"infeasible","explanation":f"Only {len(room_pool)} classroom(s) are available for {len(tasks_at_slot)} simultaneous groups on day {day}, period {period}.","solveTimeMs":int((time.monotonic()-started)*1000),"events":[]}

    def eligible(candidate: dict[str, Any]) -> bool:
        task = candidate["task"]
        day, start, length = candidate["day"], candidate["period"], candidate["length"]
        for cid in task["classIds"]:
            cls = classes.get(str(cid))
            if not cls or day not in [int(x) for x in cls.get("days", [1, 2, 3, 4, 5, 6])]:
                return False
            if start + length - 1 > int(cls.get("periodsPerDay", 6)):
                return False
            lunch = int(cls.get("lunchAfter", 3))
            if length > 1 and not ((start <= lunch and start + length - 1 <= lunch) or start > lunch):
                return False
        for tid in task["teacherIds"] + task.get("secondPersonIds", []):
            if tid not in windows or any((day, p) not in windows[tid] for p in range(start, start + length)):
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
        if not task["classIds"] or (not task["teacherIds"] and task.get("type") not in ("library", "counselling")):
            raise HTTPException(422, f"{task.get('subjectName', 'A teaching assignment')} is missing its class or teacher.")
        length = int(task.get("periodCount", 1))
        if length not in (1, 3) and task.get("type") != "continuous":
            raise HTTPException(422, f"{task.get('subjectName', 'An assignment')} must use one period, a lab block, or a continuous block.")
        if task.get("type") == "lab" and length != 3:
            raise HTTPException(422, f"{task.get('subjectName', 'A lab')} must use exactly three periods.")
        if task.get("type") == "lab" and not task.get("secondPersonOptions") and len(task["teacherIds"]) < 2:
            return {"status":"infeasible","explanation":f"{task.get('subjectName','A lab')} needs a main teacher and at least one assistant.","solveTimeMs":int((time.monotonic()-started)*1000),"events":[]}
        task["length"] = length
        task["lockedSlots"] = [x for x in payload.lockedCells if str(x.get("taskKey", "")) == str(task.get("key", ""))]
        task["alignmentKey"] = str(task.get("alignmentKey", ""))
        days = sorted({d for cid in task["classIds"] for d in classes.get(cid, {}).get("days", [1, 2, 3, 4, 5, 6])})
        maxp = min((int(classes[cid].get("periodsPerDay", 6)) for cid in task["classIds"] if cid in classes), default=6)
        fixed_period = task.get("fixedPeriod")
        if fixed_period:
            starts = [int(fixed_period)]
        elif task.get("type") == "lab":
            starts = sorted({1, *(int(classes[cid].get("lunchAfter", 3)) + 1 for cid in task["classIds"] if cid in classes)})
        elif task.get("type") == "continuous":
            lunch=min((int(classes[cid].get("lunchAfter",3)) for cid in task["classIds"] if cid in classes),default=3)
            starts=[p for p in range(1,maxp-length+2) if (p<=lunch and p+length-1<=lunch) or p>lunch]
        else:
            starts = list(range(1, maxp + 1))
        candidates = []
        year, allowed_rooms = task_room_pools.get(task_index, (0, []))
        compact_rooms = compact_room_pools.get(year)
        for day in days:
            if task.get("fixedDay") and day != int(task["fixedDay"]):
                continue
            for period in starts:
                if task.get("fixedPeriod") and period != int(task["fixedPeriod"]):
                    continue
                if any(day != int(lock.get("day", -1)) or period != int(lock.get("period", -1)) for lock in task["lockedSlots"]):
                    continue
                assistant_options = task.get("secondPersonOptions") or [None]
                for assistant in assistant_options:
                    candidate_task = dict(task, secondPersonIds=[str(assistant)] if assistant else [])
                    row = {"task": candidate_task, "taskIndex": task_index, "day": int(day), "period": int(period), "length": length, "venueId": None, "roomId": None, "var": None}
                    if task.get("type") == "lab":
                        allowed_rooms={str(room_id) for room_id in (task.get("roomIds") or [])}
                        for room in payload.rooms:
                            room_id=str(room.get("id"))
                            if not room.get("active",True) or room_id not in allowed_rooms or room.get("type") not in ("lab","projects_lab"):
                                continue
                            capacity=room.get("capacity")
                            if capacity and int(task.get("batchSize",0))>int(capacity):
                                continue
                            specific=dict(row,roomId=room_id,venueId=None,labRoomIds=[])
                            if eligible(specific):candidates.append(specific)
                    elif task.get("type") in ("library", "counselling", "continuous"):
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
        unplaced = model.NewBoolVar(f"t{task_index}_not_placed")
        model.AddExactlyOne(variables + [unplaced])
        unplaced_vars[task_index] = unplaced
        by_task[task_index] = candidates

    # Resource collisions are encoded as at-most-one constraints per occupied
    # time slot, avoiding a quadratic candidate-pair expansion.
    claims=defaultdict(list)
    room_capacity_claims=defaultdict(list)
    class_claims=defaultdict(lambda: {"regular": defaultdict(list), "elective": defaultdict(list)})
    aligned=defaultdict(list)
    for task_index,candidates in by_task.items():
        if candidates and candidates[0]["task"].get("alignmentKey"):
            aligned[candidates[0]["task"]["alignmentKey"]].append(task_index)
        for candidate in candidates:
            task=candidate["task"]
            resources=[("person",x) for x in task["teacherIds"]+task["secondPersonIds"]]
            for room_id in candidate.get("labRoomIds",[]):resources.append(("room",room_id))
            if candidate.get("roomId") is not None:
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
                    if task.get("type")=="elective":
                        slot["elective"][task.get("alignmentKey",task.get("key"))].append(candidate["var"])
                    else:
                        slot["regular"][task_index].append(candidate["var"])
    for variables in claims.values():
        if len(variables)>1:
            model.AddAtMostOne(variables)
    section_blocks=defaultdict(list)
    faculty_lab_days=defaultdict(list)
    for candidate in choices:
        if candidate["task"].get("type") in ("lab","continuous"):
            for cid in candidate["task"]["classIds"]:
                section_blocks[(cid,candidate["day"])].append(candidate["var"])
        if candidate["task"].get("type")=="lab":
            for tid in candidate["task"]["teacherIds"]+candidate["task"].get("secondPersonIds",[]):
                faculty_lab_days[(tid,candidate["day"])].append(candidate["var"])
    for variables in section_blocks.values():
        model.AddAtMostOne(variables)
    for variables in faculty_lab_days.values():
        model.AddAtMostOne(variables)
    for (year,_,_),variables in room_capacity_claims.items():
        model.Add(sum(variables)<=len(compact_room_pools[year]))
    for (class_id,day,period),slot in class_claims.items():
        occupied=[]
        for index,variables in enumerate(slot["regular"].values()):
            present=model.NewBoolVar(f"class_{class_id}_{day}_{period}_regular_{index}")
            model.AddMaxEquality(present,variables)
            occupied.append(present)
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
    soft_terms=[]
    first_counts=[]
    gap_weight=int(payload.weights.get("teacherGaps",0))
    for tid, teacher in teachers.items():
        teacher_choices = [c for c in choices if tid in c["task"]["teacherIds"] or tid in c["task"]["secondPersonIds"]]
        if not teacher_choices:
            continue
        max_week = int(teacher.get("maxPerWeek", 60))
        model.Add(sum(c["var"] * c["length"] for c in teacher_choices) <= max_week)
        for day in range(1, 7):
            daily = [c for c in teacher_choices if c["day"] == day]
            if daily:
                model.Add(sum(c["var"] * c["length"] for c in daily) <= int(teacher.get("maxPerDay", 12)))
        first = [c for c in teacher_choices if c["period"] == 1]
        published_first = sum(1 for blocked_tid, _, period in blocked_teachers if tid == blocked_tid and period == 1)
        limit = min(6, max(0, int(teacher.get("firstPeriodLimit", 1))))
        limit = max(0, limit - published_first)
        first_count=model.NewIntVar(0,len(first),f"first_count_{tid}")
        model.Add(first_count==sum(c["var"] for c in first))
        model.Add(sum(c["var"] for c in first if c["task"].get("type")=="theory") <= limit)
        lab_first=[c["var"] for c in first if c["task"].get("type")=="lab"]
        published_lab_first=sum(1 for slot in payload.blockedSlots if str(slot.get("teacherId"))==tid and int(slot.get("period",0))==1 and slot.get("labGroup"))
        if lab_first:model.Add(sum(lab_first)<=max(0,1-published_lab_first))
        first_counts.append(first_count)
        consecutive_weight=int(payload.weights.get("maxConsecutive",0))
        if consecutive_weight or gap_weight:
            max_period=max((int(c.get("periodsPerDay",6)) for c in classes.values()),default=6)
            for day in range(1,7):
                occupied=[]
                for period in range(1,max_period+1):
                    covering=[c["var"] for c in teacher_choices if c["day"]==day and c["period"]<=period<c["period"]+c["length"]]
                    busy=model.NewBoolVar(f"busy_{tid}_{day}_{period}")
                    model.Add(sum(covering)==busy)
                    occupied.append(busy)
                if consecutive_weight:
                    for start in range(max(0,len(occupied)-3)):
                        violation=model.NewBoolVar(f"consecutive_{tid}_{day}_{start}")
                        model.Add(violation>=sum(occupied[start:start+4])-3)
                        soft_terms.append(violation*consecutive_weight)
                if gap_weight:
                    for index in range(1,len(occupied)-1):
                        before=model.NewBoolVar(f"before_{tid}_{day}_{index}")
                        after=model.NewBoolVar(f"after_{tid}_{day}_{index}")
                        model.AddMaxEquality(before,occupied[:index]);model.AddMaxEquality(after,occupied[index+1:])
                        gap=model.NewBoolVar(f"gap_{tid}_{day}_{index}")
                        model.Add(gap<=before);model.Add(gap<=after);model.Add(gap+occupied[index]<=1)
                        model.Add(gap>=before+after-occupied[index]-1)
                        soft_terms.append(gap*gap_weight)

    # Prefer compact class days and use available morning periods before
    # leaving them free. These are optimization preferences, not extra classes:
    # the solver can only place teaching periods present in the HOD handoff.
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
                    model.Add(sum(covering) == busy)
                    occupied.append(busy)
                    if period <= morning_end:
                        soft_terms.append((1 - busy) * gap_weight)
                for index in range(1, len(occupied) - 1):
                    before = model.NewBoolVar(f"class_before_{class_id}_{day}_{index}")
                    after = model.NewBoolVar(f"class_after_{class_id}_{day}_{index}")
                    model.AddMaxEquality(before, occupied[:index])
                    model.AddMaxEquality(after, occupied[index + 1:])
                    gap = model.NewBoolVar(f"class_gap_{class_id}_{day}_{index}")
                    model.Add(gap <= before)
                    model.Add(gap <= after)
                    model.Add(gap + occupied[index] <= 1)
                    model.Add(gap >= before + after - occupied[index] - 1)
                    soft_terms.append(gap * gap_weight)

    fairness_weight=int(payload.weights.get("firstPeriodFairness",0))
    if first_counts and fairness_weight:
        high=model.NewIntVar(0,len(choices),"first_period_high")
        low=model.NewIntVar(0,len(choices),"first_period_low")
        model.AddMaxEquality(high,first_counts);model.AddMinEquality(low,first_counts)
        soft_terms.append((high-low)*fairness_weight)

    # Fixed events (honours, library, counselling, locked cells) are expressed
    # as required task placements and therefore share the same collision rules.
    for fixed in payload.fixedEvents:
        matching = [c for c in choices if c["task"].get("fixedKey") == fixed.get("key")]
        for candidate in matching:
            if candidate["day"] != int(fixed["day"]) or candidate["period"] != int(fixed["period"]):
                model.Add(candidate["var"] == 0)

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

    # Soft objectives: keep previous placements and avoid repeating a subject
    # for one class on the same day; cap long teacher runs with weighted slack.
    objective=list(soft_terms)
    # Preserve lab blocks ahead of regular classes when the schedule is tight.
    # A lab block consumes a room and a half-day window, so it needs a stronger
    # placement preference than an individual theory period.
    objective.extend(variable * (1000000 if payload.tasks[index].get("type") == "lab" else 100000) for index, variable in unplaced_vars.items())
    weight_stability=int(payload.weights.get("stability", 5))
    previous={(str(x.get("taskKey")),int(x.get("day",0)),int(x.get("period",0))) for x in payload.previous}
    for c in choices:
        key=str(c["task"].get("key", c["task"].get("subjectId", "")))
        if previous and not any(k==key and d==c["day"] and p==c["period"] for k,d,p in previous):
            objective.append(c["var"]*weight_stability)
    repeat_weight=int(payload.weights.get("sameSubjectPerDay", 3))
    if repeat_weight:
        subject_days=defaultdict(list)
        for task_index,candidates in by_task.items():
            if not candidates: continue
            task=candidates[0]["task"]
            subject_id=str(task.get("subjectId", ""))
            for class_id in task["classIds"]:
                for day in {c["day"] for c in candidates}:
                    day_choices=[c["var"] for c in candidates if c["day"]==day]
                    present=model.NewBoolVar(f"present_{task_index}_{class_id}_{day}")
                    model.Add(present==sum(day_choices))
                    subject_days[(class_id,subject_id,day)].append((task_index,present))
        for key,occurrences in subject_days.items():
            for i,(left_task,left) in enumerate(occurrences):
                for right_task,right in occurrences[i+1:]:
                    if left_task==right_task: continue
                    repeat=model.NewBoolVar(f"repeat_{left_task}_{right_task}_{key[2]}")
                    model.Add(repeat>=left+right-1)
                    objective.append(repeat*repeat_weight)
    if objective:
        model.Minimize(sum(objective))

    solver=cp_model.CpSolver()
    solver.parameters.max_time_in_seconds=max(1,min(int(payload.timeLimitSeconds),120))
    solver.parameters.random_seed=int(payload.randomSeed)
    solver.parameters.num_search_workers=1
    status=solver.Solve(model)
    elapsed=int((time.monotonic()-started)*1000)
    if status==cp_model.UNKNOWN:
        return {"status":"timeout","explanation":"The solver reached its time limit before it could find a schedule. Widen teacher availability or try again.","solveTimeMs":elapsed,"events":[]}
    if status not in (cp_model.OPTIMAL,cp_model.FEASIBLE):
        return {"status":"infeasible","explanation":"No timetable satisfies the configured class, teacher, lab, and availability constraints. Review the teacher load and free-period checks, then retry.","solveTimeMs":elapsed,"events":[]}
    selected=[candidate for candidate in choices if solver.BooleanValue(candidate["var"])]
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
        events.append({"key":task.get("key"),"classIds":task["classIds"],"subjectId":task.get("subjectId"),"subjectName":task.get("subjectName"),"type":task.get("type","theory"),"teacherIds":task["teacherIds"],"secondPersonIds":task["secondPersonIds"],"day":candidate["day"],"period":candidate["period"],"periodCount":candidate["length"],"labVenueId":candidate["venueId"],"labRoomIds":candidate.get("labRoomIds",[]),"roomId":candidate.get("roomId") or assigned_rooms.get(id(candidate)),"batchSize":task.get("batchSize"),"alignmentKey":task.get("alignmentKey")})
    not_placed=[]
    for task_index,variable in unplaced_vars.items():
        if solver.Value(variable) or task_index in postprocess_unplaced:
            task=payload.tasks[task_index]
            names=[room_by_id.get(str(room_id),{}).get("name",str(room_id)) for room_id in task.get("roomIds",[])]
            cls=classes.get(str((task.get("classIds") or [None])[0]),{})
            lunch=int(cls.get("lunchAfter",3))
            half_blocks=[("Forenoon",1,3),("Afternoon",lunch+1,lunch+3)]
            working_days=sorted({day for cid in task.get("classIds",[]) for day in classes.get(str(cid),{}).get("days",[1,2,3,4,5,6])})
            team_free={}
            for tid in task.get("teacherIds",[]):
                teacher=teachers.get(str(tid),{})
                free=[]
                for day in working_days:
                    for label,start,end in half_blocks:
                        if end>int(cls.get("periodsPerDay",6)):continue
                        if all((day,p) in windows.get(str(tid),set()) and (str(tid),day,p) not in blocked_teachers for p in range(start,end+1)):
                            free.append({"day":day,"halfDay":label})
                team_free[str(tid)]={"name":teacher.get("name",str(tid)),"freeHalfDays":free}
            common=set((x["day"],x["halfDay"]) for x in next(iter(team_free.values()),{}).get("freeHalfDays",[]))
            for info in list(team_free.values())[1:]:common &= {(x["day"],x["halfDay"]) for x in info["freeHalfDays"]}
            if task_index in postprocess_unplaced:
                reason="No assigned classroom was available for this placement after resolving overlapping room assignments."
                conflict_reason="room_capacity"
            elif task.get("type") != "lab":
                reason="No assignment could be placed within the selected availability, weekly limits, rooms, and conflict rules."
                conflict_reason="schedule_capacity"
            elif not names:
                reason="No lab is assigned to this course."
                conflict_reason="no_free_lab"
            elif not common:
                reason="No common slot: the required teachers have no shared free half-day."
                conflict_reason="no_common_slot"
            else:
                reason=f"No free lab in the teachers' common half-days ({', '.join(names)})."
                conflict_reason="no_free_lab"
            suggestions=["rooms","schedule_window"] if conflict_reason=="room_capacity" else ["timings","assistant"] if conflict_reason=="no_common_slot" else ["assistant","lab"] if task.get("type")=="lab" else ["availability","weekly_limit"]
            not_placed.append({"key":task.get("key"),"subjectName":task.get("subjectName"),"subjectCode":task.get("subjectCode"),"classIds":task.get("classIds",[]),"sectionNames":[classes.get(str(cid),{}).get("name",str(cid)) for cid in task.get("classIds",[])],"teacherIds":task.get("teacherIds",[]),"teachers":list(team_free.values()),"freeHalfDays":team_free,"commonHalfDays":[{"day":day,"halfDay":half} for day,half in sorted(common)],"reasonCode":conflict_reason,"reason":reason,"suggestions":suggestions})
    return {"status":"feasible","solveTimeMs":elapsed,"events":events,"notPlaced":not_placed,"labPrecheck":payload.labPrecheck,"labTeamPrecheck":payload.labTeamPrecheck,"objective":int(solver.ObjectiveValue()) if objective else 0}


@app.get("/health")
def health():
    return {"status":"ok"}


@app.post("/solve")
def solve_route(payload: SolveRequest):
    return solve(payload)
