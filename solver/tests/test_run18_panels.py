"""Synthetic Run 18 test for Strict/Preferred/Ignored rows, panelData, decisionGroups, and /check-row-fix."""
from __future__ import annotations

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from checker import check_schedule
from failure_panels import check_row_fix
from main import SolveRequest, solve


def make_synthetic_run18() -> dict:
    """4 sections of Year 3, plan n-2, 3 unplaced lab blocks, teacher with no common free 3-period slot."""
    days = [1, 2, 3, 4, 5, 6]
    classes = [
        {"id": f"c{i}", "name": f"III CSE {chr(65 + i)}", "year": 3, "days": days, "periodsPerDay": 6, "lunchAfter": 3}
        for i in range(4)
    ]
    rooms = [
        {"id": "R101", "name": "R101", "type": "classroom", "year": 3, "capacity": 60, "active": True},
        {"id": "R102", "name": "R102", "type": "classroom", "year": 3, "capacity": 60, "active": True},
        {"id": "R103", "name": "R103", "type": "classroom", "year": 3, "capacity": 60, "active": True},
        {"id": "R104", "name": "R104", "type": "classroom", "year": 3, "capacity": 60, "active": True},
        {"id": "LAB1", "name": "LAB1", "type": "lab", "year": 3, "capacity": 30, "active": True},
        {"id": "LAB2", "name": "LAB2", "type": "lab", "year": 3, "capacity": 30, "active": True},
        {"id": "LAB3", "name": "LAB3", "type": "lab", "year": 3, "capacity": 30, "active": True},
    ]
    # T1 has no free 3-period slot (P1 and P4 unavailable on every day -> teacher_busy on all 12 starts)
    t1_unavail = [[d, p] for d in days for p in (1, 4)]
    teachers = [
        {"id": "T1", "name": "Dr. Alpha", "maxPerWeek": 26, "maxPerDay": 6, "firstPeriodLimit": 6, "unavailableSlots": t1_unavail},
        {"id": "T2", "name": "Dr. Beta", "maxPerWeek": 26, "maxPerDay": 6, "firstPeriodLimit": 6},
        {"id": "T3", "name": "Dr. Gamma", "maxPerWeek": 26, "maxPerDay": 6, "firstPeriodLimit": 6},
        {"id": "T4", "name": "Dr. Delta", "maxPerWeek": 26, "maxPerDay": 6, "firstPeriodLimit": 6},
        {"id": "T5", "name": "Dr. Epsilon", "maxPerWeek": 26, "maxPerDay": 6, "firstPeriodLimit": 6},
        {"id": "T6", "name": "Dr. Zeta", "maxPerWeek": 26, "maxPerDay": 6, "firstPeriodLimit": 6},
        {"id": "T7", "name": "Dr. Eta", "maxPerWeek": 26, "maxPerDay": 6, "firstPeriodLimit": 6},
        {"id": "T8", "name": "Dr. Theta", "maxPerWeek": 26, "maxPerDay": 6, "firstPeriodLimit": 6},
        {"id": "A1", "name": "Asst One", "maxPerWeek": 26, "maxPerDay": 6, "firstPeriodLimit": 6},
        {"id": "A2", "name": "Asst Two", "maxPerWeek": 26, "maxPerDay": 6, "firstPeriodLimit": 6},
    ]
    tasks = []
    # 3 lab blocks that cannot be placed:
    # - L1: T1 has no free 3-period slot (unavailable P1 & P4 every day)
    # - L2: LAB1 is blocked on all 12 starts (rooms in use), while LAB2/LAB3 are free!
    # - L3: LAB1 is blocked on all 12 starts (rooms in use), while LAB2/LAB3 are free!
    tasks.append({
        "key": "lab-cns-c0", "subjectName": "CNS Lab", "subjectCode": "CSL1", "type": "lab",
        "periodCount": 3, "classIds": ["c0"], "teacherIds": ["T1", "A1"], "secondPersonIds": [],
        "roomIds": ["LAB2"], "roomGroups": [["LAB2"]], "requiresAssistant": True,
    })
    tasks.append({
        "key": "lab-oose-c1", "subjectName": "OOSE Lab", "subjectCode": "CSL2", "type": "lab",
        "periodCount": 3, "classIds": ["c1"], "teacherIds": ["T2", "A1"], "secondPersonIds": [],
        "roomIds": ["LAB1"], "roomGroups": [["LAB1"]], "requiresAssistant": True,
    })
    tasks.append({
        "key": "lab-ml-c2", "subjectName": "ML Lab", "subjectCode": "CSL3", "type": "lab",
        "periodCount": 3, "classIds": ["c2"], "teacherIds": ["T3", "A2"], "secondPersonIds": [],
        "roomIds": ["LAB1"], "roomGroups": [["LAB1"]], "requiresAssistant": True,
    })
    # Theory load across 4 sections: 22 periods each = 88 room-periods.
    # n_minus_2 = 2 rooms * 36 slots = 72 room-periods -> room_count_rule blocks ~16 classes!
    # All assigned rooms = 4 rooms * 36 = 144 room-periods -> easily fits when room_count_rule is Preferred/Ignored.
    theory_teachers = ["T4", "T5", "T6", "T7", "T8", "T2", "T3"]
    for ci in range(4):
        used = 3 if ci < 3 else 0
        for subj_i in range(5):
            tid = theory_teachers[(ci + subj_i) % len(theory_teachers)]
            count = 5 if subj_i < 2 else 4
            used += count
            for k in range(count):
                tasks.append({
                    "key": f"th-c{ci}-s{subj_i}-{k}",
                    "subjectName": f"Subject {subj_i + 1}",
                    "subjectCode": f"CS30{subj_i + 1}",
                    "type": "theory",
                    "periodCount": 1,
                    "classIds": [f"c{ci}"],
                    "teacherIds": [tid],
                    "secondPersonIds": [],
                })
        for lk in range(36 - used):
            tasks.append({
                "key": f"lib-c{ci}-{lk}",
                "subjectName": "Library",
                "subjectCode": "LIB",
                "type": "library",
                "periodCount": 1,
                "classIds": [f"c{ci}"],
                "teacherIds": [],
                "secondPersonIds": [],
            })
    # Block LAB1 on all 6 days so OOSE Lab and ML Lab have "Lab rooms in use" on all 12 starts,
    # while LAB2 and LAB3 remain free as usable rooms in the panel.
    blocked_slots = [{"roomId": "LAB1", "day": d, "period": p, "label": "Published IV Year Lab"} for d in days for p in range(1, 7)]
    return {
        "years": [{"year": 3, "days": days, "periodsPerDay": 6, "lunchAfter": 3}],
        "classes": classes,
        "teachers": teachers,
        "rooms": rooms,
        "tasks": tasks,
        "blockedSlots": blocked_slots,
        "roomCountRule": "n_minus_2",
        "roomPlanMode": "strict",
        "roomCountContext": {"collegeSectionCount": 4, "selectedSectionCount": 4},
        "timeLimitSeconds": 6,
        "diagnose": True,
    }


class Run18PanelsTest(unittest.TestCase):
    def test_synthetic_run18_returns_rules_and_lab_panels(self):
        payload = make_synthetic_run18()
        res = solve(SolveRequest(**payload))

        # 1. Strict/Preferred/Ignored rule rows must include room_count_rule with placesIfPreferred / placesIfIgnored
        rules = res.get("conflictingRules") or []
        self.assertTrue(len(rules) >= 1, f"Expected conflictingRules, got: {rules}")
        rc_rule = next((r for r in rules if r["id"] == "room_count_rule"), None)
        self.assertIsNotNone(rc_rule, f"Expected room_count_rule in conflictingRules: {rules}")
        self.assertGreater(rc_rule["placesIfPreferred"], 0)
        self.assertGreaterEqual(rc_rule["placesIfIgnored"], rc_rule["placesIfPreferred"])

        # 2. All 3 unplaced lab blocks must have dataProblems rows with complete panelData
        lab_problems = [p for p in (res.get("dataProblems") or []) if p.get("problemKind") == "lab_block"]
        self.assertEqual(len(lab_problems), 3, f"Expected 3 lab panel rows, got {len(lab_problems)}")
        by_key = {p["taskKey"]: p for p in lab_problems}
        self.assertSetEqual(set(by_key.keys()), {"lab-cns-c0", "lab-oose-c1", "lab-ml-c2"})

        # Check CNS Lab (teacher T1 has no free start -> Change teacher or Free teacher time fits)
        cns_panel = by_key["lab-cns-c0"]["panelData"]
        self.assertEqual(cns_panel["periodCount"], 3)
        self.assertEqual(len(cns_panel["startOptions"]), 12)
        self.assertTrue(any(c["usable"] for c in cns_panel["candidateTeachers"]["mainCandidates"]))
        self.assertTrue(any(s["canFreeToFit"] for s in cns_panel["startOptions"]))
        self.assertTrue(any(s["crossesLunch"] for s in cns_panel["moreStartOptions"]["otherStarts"]))

        # Check OOSE Lab (LAB1 blocked -> Add lab room LAB2/LAB3 fits!)
        oose_panel = by_key["lab-oose-c1"]["panelData"]
        usable_room_ids = {r["id"] for r in oose_panel["usableRooms"] if r["usable"]}
        self.assertTrue("LAB2" in usable_room_ids or "LAB3" in usable_room_ids)
        self.assertEqual(oose_panel["defaultOption"], "add_lab_room")

        # 3. Decision groups exist and name real causes
        groups = res.get("decisionGroups") or []
        self.assertTrue(len(groups) >= 1, "Expected decisionGroups for unplaced non-lab classes")

        # 4. Live check (<2s) for each of the 4 options
        check_payload = {**payload, "events": res.get("events") or []}
        r_add = check_row_fix(check_payload, {"kind": "add_lab_room", "taskKey": "lab-oose-c1", "roomId": "LAB3"})
        self.assertTrue(r_add["fits"], r_add)
        self.assertLess(r_add["elapsedMs"], 2000)

        r_teach = check_row_fix(check_payload, {"kind": "change_teacher", "taskKey": "lab-cns-c0", "teacherId": "T4"})
        self.assertTrue(r_teach["fits"], r_teach)

        r_free = check_row_fix(check_payload, {"kind": "free_teacher_time", "taskKey": "lab-cns-c0", "day": 1, "startPeriod": 1})
        self.assertTrue(r_free["fits"], r_free)

        # Crosses-lunch start (P2..P4 with lunchAfter=3) must be rejected
        r_lunch = check_row_fix(check_payload, {"kind": "more_start_periods", "taskKey": "lab-cns-c0", "extraStarts": [{"day": 1, "startPeriod": 2}]})
        self.assertFalse(r_lunch["fits"], r_lunch)
        self.assertIn("lunch", r_lunch["explanation"].lower())

        # 5. Applying fixes + switching room plan to all_assigned_rooms produces a feasible timetable with 0 checker violations
        fixed = make_synthetic_run18()
        fixed["roomCountRule"] = "all_assigned_rooms"
        for t in fixed["tasks"]:
            if t["key"] == "lab-cns-c0":
                t["teacherIds"] = ["T4", "A1"]
            elif t["key"] in ("lab-oose-c1", "lab-ml-c2"):
                t["roomIds"] = ["LAB1", "LAB3"]
                t["roomGroups"] = [["LAB1"], ["LAB3"]]
        solved = solve(SolveRequest(**fixed))
        self.assertEqual(solved["status"], "feasible")
        self.assertEqual(len(solved.get("notPlaced") or []), 0)
        chk = check_schedule(fixed, solved["events"])
        self.assertEqual(len(chk["hardViolations"]), 0, chk["hardViolations"])

    def test_dynamic_grid_starts_not_hardcoded(self):
        """5 days, 7 periods/day, lunch after P4, 2-period lab -> 5*(3+2)=25 legal starts (not 12!)."""
        days = [1, 2, 3, 4, 5]
        payload = {
            "years": [{"year": 2, "days": days, "periodsPerDay": 7, "lunchAfter": 4}],
            "classes": [{"id": "e1", "name": "II ECE A", "year": 2, "days": days, "periodsPerDay": 7, "lunchAfter": 4}],
            "teachers": [
                {"id": "ET1", "name": "Prof E1", "maxPerWeek": 26, "maxPerDay": 6, "unavailableSlots": [[d, p] for d in days for p in range(1, 8)]},
                {"id": "ET2", "name": "Prof E2", "maxPerWeek": 26, "maxPerDay": 6},
            ],
            "rooms": [
                {"id": "ER1", "name": "ER1", "type": "classroom", "year": 2, "active": True},
                {"id": "EL1", "name": "EL1", "type": "lab", "year": 2, "active": True},
            ],
            "tasks": [
                {"key": "ece-lab", "subjectName": "ECE Lab", "subjectCode": "ECL1", "type": "lab", "periodCount": 2, "classIds": ["e1"], "teacherIds": ["ET1", "ET2"], "secondPersonIds": [], "roomIds": ["EL1"], "roomGroups": [["EL1"]], "requiresAssistant": True},
            ],
            "timeLimitSeconds": 4,
            "diagnose": True,
        }
        res = solve(SolveRequest(**payload))
        lab_p = next(p for p in (res.get("dataProblems") or []) if p.get("taskKey") == "ece-lab")
        # Morning segment [1,2,3,4] has 3 starts of length 2 (P1,P2,P3); afternoon [5,6,7] has 2 starts (P5,P6) -> 5*5 = 25!
        self.assertEqual(len(lab_p["panelData"]["startOptions"]), 25)
        self.assertEqual(lab_p["panelData"]["gridSummary"]["days"], [1, 2, 3, 4, 5])
        self.assertEqual(lab_p["panelData"]["gridSummary"]["periodsPerDay"], 7)


if __name__ == "__main__":
    unittest.main()
