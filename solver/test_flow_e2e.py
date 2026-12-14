"""End-to-end verification tests for precheck, room-count rule (n-2 / n-3 / inactive),
two full department datasets (CSE 6x6 and ECE 5x7), staged solver timings,
rule report trade-offs, impossible strict conflict Accept/Ignore/Best-Effort,
and live review edit validation via the shared independent checker.
"""
from __future__ import annotations

import json
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from main import SolveRequest, solve
from precheck import precheck
from checker import check_schedule, simulate_and_check_move
from suggestions import decide_suggestion


def build_cse_dataset(
    *,
    active_classrooms: int = 12,
    inactive_classrooms: int = 0,
    room_count_rule: str = "n_minus_2",
    lab_blocks_per_section: int = 2,
) -> dict:
    """Dataset 1: 14 classes across Years 2-4 (6 CSE/CSC/CSM Y2, 4 Y3, 4 Y4), 6 days x 6 periods."""
    classes = []
    # Year 2: 4 CSE + 1 CSC + 1 CSM = 6; Year 3: 4 CSE; Year 4: 4 CSE => n = 14 classes
    sec_specs = [
        ("2-CSE-A", "2 CSE-A", 2), ("2-CSE-B", "2 CSE-B", 2), ("2-CSE-C", "2 CSE-C", 2),
        ("2-CSE-D", "2 CSE-D", 2), ("2-CSC-A", "2 CSC", 2), ("2-CSM-A", "2 CSM", 2),
        ("3-CSE-A", "3 CSE-A", 3), ("3-CSE-B", "3 CSE-B", 3), ("3-CSE-C", "3 CSE-C", 3), ("3-CSE-D", "3 CSE-D", 3),
        ("4-CSE-A", "4 CSE-A", 4), ("4-CSE-B", "4 CSE-B", 4), ("4-CSE-C", "4 CSE-C", 4), ("4-CSE-D", "4 CSE-D", 4),
    ]
    for cid, name, yr in sec_specs:
        classes.append({"id": cid, "name": name, "year": yr, "days": [1, 2, 3, 4, 5, 6], "periodsPerDay": 6, "lunchAfter": 3, "excludedSlots": []})

    rooms = []
    for i in range(active_classrooms + inactive_classrooms):
        rooms.append({
            "id": f"CR-{i+1}",
            "name": f"Room {101 + i}",
            "type": "classroom",
            "capacity": 70,
            "active": i < active_classrooms,
            "year": [2, 3, 4][i % 3],
        })
    # 4 Lab venues (including paired labs CSLAB1+CSLAB2, CSLAB3+CSLAB4, Projects Lab, HW Lab) -> max 4 concurrent labs
    lab_rooms = [
        {"id": "CSLAB1", "name": "CSLAB1", "type": "lab", "capacity": 70, "active": True},
        {"id": "CSLAB2", "name": "CSLAB2", "type": "lab", "capacity": 70, "active": True},
        {"id": "CSLAB3", "name": "CSLAB3", "type": "lab", "capacity": 70, "active": True},
        {"id": "CSLAB4", "name": "CSLAB4", "type": "lab", "capacity": 70, "active": True},
        {"id": "PROJLAB", "name": "Projects Lab", "type": "projects_lab", "capacity": 70, "active": True},
        {"id": "HWLAB", "name": "Hardware Lab", "type": "lab", "capacity": 70, "active": True},
    ]
    rooms.extend(lab_rooms)
    lab_venues = [
        {"id": "V1", "name": "CSLAB1 + CSLAB2", "roomIds": ["CSLAB1", "CSLAB2"], "sectionsAtTime": 1, "active": True},
        {"id": "V2", "name": "CSLAB3 + CSLAB4", "roomIds": ["CSLAB3", "CSLAB4"], "sectionsAtTime": 1, "active": True},
        {"id": "V3", "name": "Projects Lab", "roomIds": ["PROJLAB"], "sectionsAtTime": 1, "active": True},
        {"id": "V4", "name": "Hardware Lab", "roomIds": ["HWLAB"], "sectionsAtTime": 1, "active": True},
    ]
    lab_group_choices = [[["CSLAB1", "CSLAB2"], ["CSLAB3", "CSLAB4"]], [["PROJLAB"], ["HWLAB"]]]

    # Plenty of distinct teachers (42) so teacher load fits cleanly around 24-30 periods/wk
    all_slots = [[d, p] for d in range(1, 7) for p in range(1, 7)]
    teachers = [{"id": f"T-{i}", "name": f"Prof. CSE-{i}", "availableSlots": all_slots, "availabilityMode": "strict", "firstPeriodLimit": 3, "maxPerWeek": 28} for i in range(42)]

    tasks = []
    classroom_ids = [r["id"] for r in rooms if r["type"] == "classroom" and r["active"]]
    for s_idx, (cid, cname, yr) in enumerate(sec_specs):
        # Lab blocks (3 periods each)
        for b in range(lab_blocks_per_section):
            grp_pair = lab_group_choices[(s_idx + b) % 2]
            t_main = f"T-{(s_idx * 2 + b) % 18}"
            t_asst = f"T-{18 + (s_idx * 2 + b) % 12}"
            tasks.append({
                "key": f"{cid}:LAB:{b+1}",
                "classIds": [cid],
                "subjectId": f"LAB-{b+1}",
                "subjectName": f"CSE Lab {b+1}",
                "type": "lab",
                "teacherIds": [t_main],
                "secondPersonOptions": [t_asst],
                "periodCount": 3,
                "roomGroups": grp_pair,
                "roomIds": [rid for grp in grp_pair for rid in grp],
                "batchSize": 60,
            })
        # Remaining theory + library to fill 36 slots/wk
        rem = 36 - lab_blocks_per_section * 3
        # Add 1 non-counted Library period
        tasks.append({
            "key": f"{cid}:LIB:1",
            "classIds": [cid],
            "subjectName": "Library",
            "type": "library",
            "teacherIds": [],
            "periodCount": 1,
            "countsTowardTotal": False,
            "outsideClassroom": False,
        })
        for t_num in range(rem - 1):
            t_id = f"T-{30 + (s_idx + t_num) % 12}" if (s_idx + t_num) % 5 == 0 else f"T-{(s_idx * 3 + t_num) % 42}"
            subj_idx = t_num % 5
            tasks.append({
                "key": f"{cid}:SUB{subj_idx}:{t_num}",
                "classIds": [cid],
                "subjectId": f"SUB-{yr}-{subj_idx}",
                "subjectName": f"CSE Course {yr}.{subj_idx+1}",
                "type": "theory",
                "teacherIds": [t_id],
                "periodCount": 1,
                "roomIds": classroom_ids,
                "batchSize": 60,
            })

    return {
        "years": [{"year": y, "periodsPerDay": 6, "lunchAfter": 3, "days": [1, 2, 3, 4, 5, 6]} for y in (2, 3, 4)],
        "classes": classes,
        "tasks": tasks,
        "teachers": teachers,
        "rooms": rooms,
        "labVenues": lab_venues,
        "roomCountRule": room_count_rule,
        "roomPoolSettings": {"allowBorrow": True, "roomCountRule": room_count_rule},
        "weights": {"sameSubjectPerDay": 3, "teacherGaps": 2, "firstPeriodFairness": 1},
        "timeLimitSeconds": 25,
        "randomSeed": 42,
    }


def build_ece_dataset() -> dict:
    """Dataset 2: Completely different department (ECE), 6 sections, 5 days x 6 periods (30/wk vs CSE 36/wk),
    different teachers, 4 classrooms (n - 2 = 4), 3 lab venues, and elective alignment.
    """
    classes = [
        {"id": f"ECE-{yr}-{sec}", "name": f"{yr} ECE-{sec}", "year": yr, "days": [1, 2, 3, 4, 5], "periodsPerDay": 6, "lunchAfter": 3, "excludedSlots": []}
        for yr in (2, 3) for sec in ("A", "B", "C")
    ]
    rooms = [
        {"id": "E-301", "name": "ECE 301", "type": "classroom", "capacity": 65, "active": True, "year": 2},
        {"id": "E-302", "name": "ECE 302", "type": "classroom", "capacity": 65, "active": True, "year": 2},
        {"id": "E-303", "name": "ECE 303", "type": "classroom", "capacity": 65, "active": True, "year": 3},
        {"id": "E-304", "name": "ECE 304", "type": "classroom", "capacity": 65, "active": True, "year": 3},
        {"id": "E-LAB1", "name": "DSP Lab", "type": "lab", "capacity": 65, "active": True},
        {"id": "E-LAB2", "name": "VLSI Lab", "type": "lab", "capacity": 65, "active": True},
        {"id": "E-LAB3", "name": "Comm Lab", "type": "lab", "capacity": 65, "active": True},
        {"id": "E-LAB4", "name": "Analog Lab", "type": "lab", "capacity": 65, "active": True},
    ]
    lab_venues = [
        {"id": "EV1", "name": "DSP + VLSI", "roomIds": ["E-LAB1", "E-LAB2"], "sectionsAtTime": 1, "active": True},
        {"id": "EV2", "name": "Comm Lab", "roomIds": ["E-LAB3"], "sectionsAtTime": 1, "active": True},
        {"id": "EV3", "name": "Analog Lab", "roomIds": ["E-LAB4"], "sectionsAtTime": 1, "active": True},
    ]
    all_slots = [[d, p] for d in range(1, 6) for p in range(1, 7)]
    teachers = [{"id": f"ET-{i}", "name": f"Dr. ECE-{i}", "availableSlots": all_slots, "availabilityMode": "strict", "firstPeriodLimit": 5, "maxPerWeek": 28} for i in range(28)]

    tasks = []
    cr_ids = [r["id"] for r in rooms if r["type"] == "classroom"]
    # 6 classes, 4 active classrooms -> n - 2 = 4 -> 2 away/half-day across 10 half-days = 20 lab blocks required.
    # Give each class 4 lab blocks (24 total >= 20) across 3 independent venues (30 weekly block capacity).
    for idx, cls in enumerate(classes):
        cid = cls["id"]
        for b in range(4):
            lab_idx = idx * 4 + b
            grp = [["E-LAB1", "E-LAB2"], ["E-LAB3"], ["E-LAB4"]][(idx + b) % 3]
            tasks.append({
                "key": f"{cid}:ELAB:{b+1}",
                "classIds": [cid],
                "subjectId": f"ELAB-{b+1}",
                "subjectName": f"ECE Hardware Lab {b+1}",
                "type": "lab",
                "teacherIds": [f"ET-{lab_idx % 12}"],
                "secondPersonOptions": [f"ET-{18 + (lab_idx % 10)}"],
                "periodCount": 3,
                "roomGroups": [grp],
                "roomIds": grp,
                "batchSize": 60,
            })
        # Add 1 elective per year across its 3 sections (3 periods/wk)
        for ep in range(3):
            tasks.append({
                "key": f"{cid}:ELEC:{ep+1}",
                "classIds": [cid],
                "subjectId": f"ELEC-{cls['year']}",
                "subjectName": "RF & Microwave (Elective)",
                "type": "elective",
                "alignmentKey": f"ECE-Y{cls['year']}-ELEC-{ep+1}",
                "teacherIds": [f"ET-{15 + (idx % 3)}"],
                "periodCount": 1,
                "roomIds": cr_ids,
                "batchSize": 60,
            })
        # Remaining 30 - 12 - 3 = 15 periods theory
        for tp in range(15):
            s_code = f"EC-{cls['year']}0{(tp % 4) + 1}"
            tasks.append({
                "key": f"{cid}:{s_code}:{tp}",
                "classIds": [cid],
                "subjectId": s_code,
                "subjectName": f"ECE Theory {(tp % 4) + 1}",
                "type": "theory",
                "teacherIds": [f"ET-{9 + (idx * 2 + (tp % 3)) % 6}"],
                "periodCount": 1,
                "roomIds": cr_ids,
                "batchSize": 60,
            })

    return {
        "years": [{"year": y, "periodsPerDay": 6, "lunchAfter": 3, "days": [1, 2, 3, 4, 5]} for y in (2, 3)],
        "classes": classes,
        "tasks": tasks,
        "teachers": teachers,
        "rooms": rooms,
        "labVenues": lab_venues,
        "roomCountRule": "n_minus_2",
        "roomPoolSettings": {"allowBorrow": True, "roomCountRule": "n_minus_2"},
        "weights": {"sameSubjectPerDay": 3, "teacherGaps": 2},
        "timeLimitSeconds": 20,
        "randomSeed": 99,
    }


class FullFlowE2ETests(unittest.TestCase):
    timings: dict[str, float] = {}

    def test_1_room_count_n2_vs_n3_and_inactive_and_too_few(self):
        # Case A: n=14, 12 active classrooms, 2 blocks/sec = 28 blocks across 12 half-days.
        # n-2 requires 24 <= 28 -> OK!
        cse_n2 = build_cse_dataset(active_classrooms=12, room_count_rule="n_minus_2", lab_blocks_per_section=2)
        chk_n2 = precheck(cse_n2)
        self.assertTrue(chk_n2["ok"], chk_n2)
        self.assertTrue(chk_n2["roomCount"]["ok"])
        self.assertEqual(chk_n2["roomCount"]["requiredLabBlocks"], 24)
        self.assertEqual(chk_n2["roomCount"]["suppliedLabBlocks"], 28)

        # Same 28 blocks under n-3 requires 12*3 = 36 blocks > 28 -> MUST BE IMPOSSIBLE in precheck
        cse_n3 = build_cse_dataset(active_classrooms=12, room_count_rule="n_minus_3", lab_blocks_per_section=2)
        chk_n3 = precheck(cse_n3)
        self.assertFalse(chk_n3["ok"])
        self.assertFalse(chk_n3["roomCount"]["ok"])
        remedy_codes = {r["code"] for r in chk_n3["roomCount"]["remedies"]}
        self.assertIn("use_n_minus_2", remedy_codes)
        self.assertIn("add_room", remedy_codes)
        self.assertIn("add_blocks", remedy_codes)

        # Case B: Too few classrooms (10 active for 14 classes)
        cse_few = build_cse_dataset(active_classrooms=10, room_count_rule="n_minus_2", lab_blocks_per_section=2)
        chk_few = precheck(cse_few)
        self.assertFalse(chk_few["ok"])
        self.assertFalse(chk_few["roomCount"]["ok"])

        # Case C: Making 1 room inactive drops 12 -> 11 active classrooms -> breaks capacity with 28 blocks!
        cse_inactive = build_cse_dataset(active_classrooms=11, inactive_classrooms=1, room_count_rule="n_minus_2", lab_blocks_per_section=2)
        chk_inactive = precheck(cse_inactive)
        self.assertFalse(chk_inactive["ok"])
        self.assertEqual(chk_inactive["roomCount"]["activeRooms"], 11)
        self.assertEqual(chk_inactive["roomCount"]["inactiveRooms"], 1)

    def test_2_cse_dataset_solve_verify_and_edit(self):
        payload = build_cse_dataset(active_classrooms=12, room_count_rule="n_minus_2", lab_blocks_per_section=2)
        t0 = time.monotonic()
        res = solve(SolveRequest(**payload))
        wall = round(time.monotonic() - t0, 3)
        FullFlowE2ETests.timings["cse_full_generation_s"] = wall

        self.assertEqual(res["status"], "feasible", res.get("explanation"))
        self.assertFalse(res.get("notPlaced"), res.get("notPlaced"))
        report = check_schedule(payload, res["events"], require_complete_grid=True)
        self.assertTrue(report["ok"], report["hardViolations"])
        # Verify room need <= active rooms on EVERY half-day
        for hd in report["roomCount"]["perHalfDay"]:
            self.assertLessEqual(hd["maxRoomsAllowed"], 12)

        # Edit validation test: find a safe cell swap in the same section (without room/teacher clash)
        theory_events = [e for e in res["events"] if e["type"] == "theory"]
        ev_a = theory_events[0]
        accepted_edit = None
        for cand_a in theory_events[:40]:
            same_sec = [e for e in theory_events if e["classIds"] == cand_a["classIds"] and e["key"] != cand_a["key"] and (e["day"], e["period"]) != (cand_a["day"], cand_a["period"])]
            for ev_b in same_sec:
                t_edit = time.monotonic()
                chk = simulate_and_check_move(payload, res["events"], cand_a["key"], int(ev_b["day"]), int(ev_b["period"]), swap_if_occupied=True)
                if chk["allowed"]:
                    FullFlowE2ETests.timings["small_edit_check_s"] = round(time.monotonic() - t_edit, 4)
                    ev_a = cand_a
                    accepted_edit = chk
                    break
            if accepted_edit:
                break
        self.assertIsNotNone(accepted_edit, "Expected at least one valid safe cell swap")

        # Small edit re-solve timing (lock labs + most theory and re-solve 1 section's theory cell move via CP-SAT)
        prev_hints = [{"taskKey": e["key"], "day": e["day"], "period": e["period"], "roomId": e.get("roomId")} for e in res["events"]]
        locked = [{"taskKey": e["key"], "day": e["day"], "period": e["period"]} for e in res["events"] if e["classIds"] != ev_a["classIds"]]
        resolve_payload = {**payload, "lockedCells": locked, "previous": prev_hints, "timeLimitSeconds": 8}
        t_resolve = time.monotonic()
        res_edit = solve(SolveRequest(**resolve_payload))
        FullFlowE2ETests.timings["small_edit_resolve_s"] = round(time.monotonic() - t_resolve, 3)
        self.assertEqual(res_edit["status"], "feasible")
        self.assertFalse(res_edit.get("notPlaced"))

        # Hard-clash edit: swap an event in a section onto another slot of the SAME section where its teacher already teaches another class
        clash_found = False
        for ev in theory_events:
            tid = ev["teacherIds"][0]
            cid = ev["classIds"][0]
            teacher_busy_elsewhere = {
                (e["day"], e["period"]) for e in res["events"]
                if tid in e["teacherIds"] and cid not in e["classIds"]
            }
            for target_day, target_p in sorted(teacher_busy_elsewhere):
                occ = next((e for e in theory_events if cid in e["classIds"] and e["day"] == target_day and e["period"] == target_p), None)
                if occ:
                    bad_move = simulate_and_check_move(payload, res["events"], ev["key"], target_day, target_p, swap_if_occupied=True)
                    self.assertFalse(bad_move["allowed"])
                    self.assertEqual(bad_move["brokenRule"]["code"], "no_teacher_clash")
                    clash_found = True
                    break
            if clash_found:
                break
        self.assertTrue(clash_found, "Expected teacher clash detection during manual edit check")

    def test_3_ece_different_department_dynamic_grid(self):
        payload = build_ece_dataset()
        chk = precheck(payload)
        self.assertTrue(chk["ok"], chk)
        t0 = time.monotonic()
        res = solve(SolveRequest(**payload))
        wall = round(time.monotonic() - t0, 3)
        FullFlowE2ETests.timings["ece_full_generation_s"] = wall

        self.assertEqual(res["status"], "feasible", res.get("explanation"))
        self.assertFalse(res.get("notPlaced"), res.get("notPlaced"))
        report = check_schedule(payload, res["events"], require_complete_grid=True)
        self.assertTrue(report["ok"], report["hardViolations"])

    def test_4_rule_report_and_impossible_case_accept_ignore(self):
        # Rule report trade-off test: small 1-day 2-section tight schedule where teacher can't avoid back-to-back
        pref_payload = {
            "years": [{"year": 1, "periodsPerDay": 2, "lunchAfter": 1, "days": [1]}],
            "classes": [{"id": "A", "name": "1-A", "year": 1, "days": [1], "periodsPerDay": 2, "lunchAfter": 1}],
            "tasks": [
                {"key": "A:S1", "classIds": ["A"], "subjectName": "Math", "type": "theory", "teacherIds": ["T1"], "periodCount": 1},
                {"key": "A:S2", "classIds": ["A"], "subjectName": "Physics", "type": "theory", "teacherIds": ["T1"], "periodCount": 1},
            ],
            "teachers": [{"id": "T1", "name": "Dr. Rao", "availableSlots": [[1, 1], [1, 2]], "availabilityMode": "strict", "firstPeriodLimit": 1, "maxPerWeek": 10}],
            "ruleSnapshot": [{"id": "R-B2B", "rule_code": "no_back_to_back", "evaluator_key": "no_back_to_back", "title": "Avoid back-to-back for Dr. Rao", "scope_type": "teacher", "scope_ref": "T1", "mode": "preferred", "weight": 50, "params": {"days_allowed": 0}}],
            "timeLimitSeconds": 5,
        }
        res_pref = solve(SolveRequest(**pref_payload))
        self.assertEqual(res_pref["status"], "feasible")
        self.assertTrue(res_pref["preferredBroken"], f"Expected preferredBroken rule report, got {res_pref}")
        self.assertEqual(res_pref["preferredBroken"][0]["code"], "no_back_to_back")

        # Impossible case proof + ranked fix + Accept & Ignore
        imp_payload = {
            "classes": [{"id": "A", "name": "3-A", "year": 3, "days": [1, 2], "periodsPerDay": 6}, {"id": "B", "name": "3-B", "year": 3, "days": [1, 2], "periodsPerDay": 6}],
            "tasks": [
                {"key": "A1", "fixedKey": "A1", "classIds": ["A"], "subjectName": "Sub 1", "teacherIds": ["T1"], "periodCount": 1, "type": "theory"},
                {"key": "B1", "fixedKey": "B1", "classIds": ["B"], "subjectName": "Sub 2", "teacherIds": ["T1"], "periodCount": 1, "type": "theory"},
            ],
            "teachers": [{"id": "T1", "name": "Prof. Tight", "availableSlots": [[1, p] for p in range(1, 7)] + [[2, p] for p in range(1, 7)], "maxPerWeek": 12, "maxPerDay": 6, "firstPeriodLimit": 1,
                          "firstHourRule": {"key": "T1-FH", "label": "Prof. Tight max 1 first-hour", "mode": "strict", "weight": 1000, "relaxations": [{"kind": "raise_limit", "teacherId": "T1", "from": 1, "to": 2}]}}],
            "fixedEvents": [{"key": "A1", "day": 1, "period": 1}, {"key": "B1", "day": 2, "period": 1}],
            "timeLimitSeconds": 5,
            "bestEffort": False,
        }
        t_imp = time.monotonic()
        res_imp = solve(SolveRequest(**imp_payload))
        FullFlowE2ETests.timings["impossibility_proof_s"] = round(time.monotonic() - t_imp, 3)
        self.assertEqual(res_imp["status"], "infeasible")
        self.assertTrue(res_imp["conflictingRules"])
        self.assertTrue(res_imp["suggestions"] and res_imp["suggestions"][0]["verified"])

        ignored = decide_suggestion(imp_payload, res_imp["suggestions"][0], accept=False)
        self.assertFalse(ignored["changed"])
        accepted = decide_suggestion(imp_payload, res_imp["suggestions"][0], accept=True, run_id="RUN-IMP", actor_id="COORD")
        self.assertTrue(accepted["changed"])
        rerun = solve(SolveRequest(**accepted["payload"]))
        self.assertEqual(rerun["status"], "feasible")
        self.assertFalse(rerun.get("notPlaced"))

    def test_5_free_period_after_lab_and_college_rules(self):
        """College-wide max_periods_per_day + free_period_after_lab + time-string lab_start_slots."""
        all_slots = [[1, p] for p in range(1, 7)]
        payload = {
            "years": [{"year": 2, "days": [1], "periodsPerDay": 6, "lunchAfter": 3, "firstPeriodStart": "08:40", "periodLength": 50, "lunchDuration": 50}],
            "classes": [{"id": "C1", "name": "2 CSE-A", "year": 2, "days": [1], "periodsPerDay": 6, "lunchAfter": 3}],
            "rooms": [
                {"id": "R1", "name": "Room 101", "type": "classroom", "capacity": 70, "active": True, "year": 2},
                {"id": "L1", "name": "CSLAB1", "type": "lab", "capacity": 70, "active": True},
            ],
            "tasks": [
                {"key": "C1:LAB", "classIds": ["C1"], "subjectName": "DBMS Lab", "type": "lab", "teacherIds": ["T1"], "secondPersonOptions": ["T3"], "periodCount": 3, "roomIds": ["L1"], "roomGroups": [["L1"]]},
                {"key": "C1:TH1", "classIds": ["C1"], "subjectName": "OS", "type": "theory", "teacherIds": ["T1"], "periodCount": 1, "roomIds": ["R1"]},
                {"key": "C1:TH2", "classIds": ["C1"], "subjectName": "CN", "type": "theory", "teacherIds": ["T2"], "periodCount": 1, "roomIds": ["R1"]},
                {"key": "C1:TH3", "classIds": ["C1"], "subjectName": "SE", "type": "theory", "teacherIds": ["T2"], "periodCount": 1, "roomIds": ["R1"]},
            ],
            "teachers": [
                {"id": "T1", "name": "Dr. Lab", "availableSlots": all_slots, "availabilityMode": "strict", "firstPeriodLimit": 6, "maxPerWeek": 24},
                {"id": "T2", "name": "Dr. Theory", "availableSlots": all_slots, "availabilityMode": "strict", "firstPeriodLimit": 6, "maxPerWeek": 24},
                {"id": "T3", "name": "Dr. Asst", "availableSlots": all_slots, "availabilityMode": "strict", "firstPeriodLimit": 6, "maxPerWeek": 24},
            ],
            "ruleSnapshot": [
                {"id": "R-LS", "rule_code": "lab_start_slots", "evaluator_key": "lab_start_slots", "title": "Labs start only at 8:40 or 12:00", "scope_type": "college", "mode": "strict", "params": {"starts": ["8:40", "12:00"]}},
                {"id": "R-FP", "rule_code": "free_period_after_lab", "evaluator_key": "free_period_after_lab", "title": "Free period after a lab", "scope_type": "college", "mode": "strict", "params": {"periods": 1}},
                {"id": "R-MP", "rule_code": "max_periods_per_day", "evaluator_key": "max_periods_per_day", "title": "Most periods a day for a teacher", "scope_type": "college", "mode": "strict", "params": {"max": 4}},
            ],
            "timeLimitSeconds": 5,
        }
        res = solve(SolveRequest(**payload))
        self.assertEqual(res["status"], "feasible", res.get("explanation"))
        report = check_schedule(payload, res["events"], require_complete_grid=True)
        self.assertTrue(report["ok"], report["hardViolations"])
        lab_ev = next(e for e in res["events"] if e["key"] == "C1:LAB")
        t1_th = next(e for e in res["events"] if e["key"] == "C1:TH1")
        # Lab starts at period 1 or 4 (8:40 or 12:00); T1 theory cannot be period 4 immediately after 1-3 lab
        self.assertIn(lab_ev["period"], (1, 4))
        self.assertNotEqual(t1_th["period"], lab_ev["period"] + 3)


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(FullFlowE2ETests)
    runner = unittest.TextTestRunner(verbosity=2)
    result = runner.run(suite)
    print("\nTIMINGS_JSON=" + json.dumps(FullFlowE2ETests.timings))
    sys.exit(0 if result.wasSuccessful() else 1)
