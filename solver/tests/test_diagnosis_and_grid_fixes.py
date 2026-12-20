"""Tests for Strict-rule diagnosis, subjectId fallback, trial-polishing invariance, and grid-driven precheck warnings."""
from __future__ import annotations

import copy
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from checker import check_schedule
from lab_capacity import lab_section_limit_facts
from main import SolveRequest, _solve_impl, _subject_key, solve
from precheck import precheck


def _build_grid_payload(
    *,
    days: list[int],
    periods_per_day: int,
    lunch_after: int,
    n_sections: int = 4,
    labs_per_section: int = 3,
    lab_len: int = 3,
    elective_periods: int = 8,
    max_sections_in_labs: int = 1,
    null_subject_ids: bool = False,
) -> dict:
    classes = [
        {
            "id": f"c{i}",
            "name": f"3 {chr(65 + i)}",
            "year": 3,
            "days": list(days),
            "periodsPerDay": periods_per_day,
            "lunchAfter": lunch_after,
        }
        for i in range(n_sections)
    ]
    rooms = [
        {"id": f"R{i}", "name": f"R{i}", "type": "classroom", "year": 3, "capacity": 60, "active": True}
        for i in range(max(n_sections, 4))
    ] + [
        {"id": f"L{i}", "name": f"LAB{i}", "type": "lab", "year": 3, "capacity": 60, "active": True}
        for i in range(3)
    ]
    teachers = [
        {"id": f"T{i}", "name": f"Teacher {i}", "maxPerWeek": 30, "maxPerDay": periods_per_day, "firstPeriodLimit": len(days)}
        for i in range(24)
    ]
    tasks = []
    elective_blocks = []
    # Synchronized electives across all sections
    per_block = elective_periods // 2 if elective_periods >= 2 else elective_periods
    rem = elective_periods - per_block
    block_counts = [c for c in (per_block, rem) if c > 0]
    for b_idx, b_count in enumerate(block_counts):
        bid = f"ELB{b_idx}"
        block_courses = []
        for opt in range(2):
            tid = f"T{18 + b_idx * 2 + opt}"
            block_courses.append({
                "id": f"c-{bid}-{opt}",
                "code": f"{bid}_{opt}",
                "name": f"Elective {b_idx}-{opt}",
                "periodsPerWeek": b_count,
                "offeredSections": [chr(65 + i) for i in range(n_sections)],
                "assignments": {chr(65 + i): [tid] for i in range(n_sections)},
            })
        elective_blocks.append({
            "id": bid,
            "code": bid,
            "name": bid,
            "periodsPerWeek": b_count,
            "sameTimeForAllSections": True,
            "sections": [{"id": c["id"], "name": chr(65 + i)} for i, c in enumerate(classes)],
            "courses": block_courses,
        })
        for p_idx in range(b_count):
            for opt in range(2):
                tasks.append({
                    "key": f"{bid}:opt{opt}:p{p_idx}",
                    "type": "elective",
                    "subjectId": None if null_subject_ids else f"sub-{bid}-{opt}",
                    "subjectCode": f"{bid}_{opt}",
                    "subjectName": f"Elective {b_idx}-{opt}",
                    "periodCount": 1,
                    "classIds": [c["id"] for c in classes],
                    "teacherIds": [f"T{18 + b_idx * 2 + opt}"],
                    "secondPersonIds": [],
                    "roomIds": [f"R{i}" for i in range(n_sections)],
                    "alignmentKey": f"{bid}:p{p_idx}",
                    "electiveBlockId": bid,
                    "electiveCourseCode": f"{bid}_{opt}",
                    "outsideClassroom": True,
                })
    # Lab blocks
    for s_idx, cls in enumerate(classes):
        for l_idx in range(labs_per_section):
            main_t = f"T{(s_idx * 3 + l_idx) % 12}"
            asst_t = f"T{12 + (s_idx + l_idx) % 6}"
            tasks.append({
                "key": f"{cls['id']}:lab{l_idx}",
                "type": "lab",
                "subjectId": None if null_subject_ids else f"sub-lab-{l_idx}",
                "subjectCode": f"LAB{l_idx}",
                "subjectName": f"Lab {l_idx}",
                "periodCount": lab_len,
                "classIds": [cls["id"]],
                "teacherIds": [main_t],
                "secondPersonIds": [],
                "secondPersonOptions": [asst_t],
                "requiresAssistant": True,
                "roomIds": [f"L{l_idx % 3}"],
                "roomGroups": [[f"L{l_idx % 3}"]],
            })
    # Fill remaining periods with theory so each section is complete
    total_slots = len(days) * periods_per_day
    used_per_sec = labs_per_section * lab_len + elective_periods
    theory_needed = max(0, total_slots - used_per_sec)
    for s_idx, cls in enumerate(classes):
        for k in range(theory_needed):
            sub_i = k % 4
            tid = f"T{(s_idx * 4 + sub_i) % 16}"
            tasks.append({
                "key": f"{cls['id']}:th{sub_i}:{k}",
                "type": "theory",
                "subjectId": None if null_subject_ids else f"sub-th-{sub_i}",
                "subjectCode": f"TH{sub_i}",
                "subjectName": f"Theory {sub_i}",
                "periodCount": 1,
                "classIds": [cls["id"]],
                "teacherIds": [tid],
                "secondPersonIds": [],
                "roomIds": [f"R{i}" for i in range(n_sections)],
            })
    return {
        "years": [{"year": 3, "days": list(days), "periodsPerDay": periods_per_day, "lunchAfter": lunch_after, "labBlockPeriods": lab_len}],
        "classes": classes,
        "rooms": rooms,
        "teachers": teachers,
        "tasks": tasks,
        "electiveBlocks": elective_blocks,
        "roomCountRule": "all_assigned_rooms",
        "roomPoolSettings": {"allowBorrow": True, "roomCountRule": "all_assigned_rooms"},
        "ruleSnapshot": [
            {
                "id": "rule-max-labs",
                "rule_code": "max_sections_in_labs",
                "evaluator_key": "max_sections_in_labs",
                "title": "Maximum sections in labs",
                "mode": "strict",
                "params": {"max": max_sections_in_labs},
            }
        ],
        "timeLimitSeconds": 10,
        "diagnose": True,
    }


class TestDiagnosisAndGridFixes(unittest.TestCase):
    def test_subject_key_fallback_and_null_subject_id_equivalence(self):
        # Explicit fallback order: subjectId -> subjectCode -> subjectName -> unique task key
        self.assertEqual(_subject_key({"subjectId": "S1", "subjectCode": "C1"}, 0), "s1")
        self.assertEqual(_subject_key({"subjectId": None, "subjectCode": "24ct00", "subjectName": "CNS"}, 0), "24ct00")
        self.assertEqual(_subject_key({"subjectId": None, "subjectCode": "", "subjectName": "IPR"}, 0), "ipr")
        self.assertEqual(_subject_key({"subjectId": None, "key": "k99"}, 7), "task:k99")

        # Same feasible run with subjectId=None vs explicit subjectId produces valid 0-violation schedules
        p_with_id = _build_grid_payload(days=[1, 2, 3, 4, 5], periods_per_day=6, lunch_after=3, n_sections=2, labs_per_section=1, lab_len=3, elective_periods=2, max_sections_in_labs=2, null_subject_ids=False)
        p_null_id = _build_grid_payload(days=[1, 2, 3, 4, 5], periods_per_day=6, lunch_after=3, n_sections=2, labs_per_section=1, lab_len=3, elective_periods=2, max_sections_in_labs=2, null_subject_ids=True)
        r_with = solve(SolveRequest(**p_with_id))
        r_null = solve(SolveRequest(**p_null_id))
        self.assertEqual(r_with["status"], "feasible")
        self.assertEqual(r_null["status"], "feasible")
        self.assertEqual(len(r_with.get("notPlaced", [])), 0)
        self.assertEqual(len(r_null.get("notPlaced", [])), 0)
        c_with = check_schedule(p_with_id, r_with["events"], require_complete_grid=True)
        c_null = check_schedule(p_null_id, r_null["events"], require_complete_grid=True)
        self.assertTrue(c_with["ok"])
        self.assertTrue(c_null["ok"])
        self.assertEqual(len(c_with["hardViolations"]), 0)
        self.assertEqual(len(c_null["hardViolations"]), 0)
        # Same task keys placed
        self.assertEqual({e["key"] for e in r_with["events"]}, {e["key"] for e in r_null["events"]})

    def test_skipping_soft_polishing_does_not_change_trial_feasibility(self):
        # Compare a model with heavy soft weights (sameSubjectPerDay, maxConsecutive, teacherGaps)
        # against the same model with zero soft weights on both feasible and infeasible cases.
        p_feas = _build_grid_payload(days=[1, 2, 3, 4, 5], periods_per_day=6, lunch_after=3, n_sections=2, labs_per_section=1, lab_len=3, elective_periods=2, max_sections_in_labs=2, null_subject_ids=True)
        p_feas_soft = copy.deepcopy(p_feas)
        p_feas_soft["weights"] = {"sameSubjectPerDay": 5, "maxConsecutive": 10, "teacherGaps": 8, "firstPeriodFairness": 4}
        p_feas_none = copy.deepcopy(p_feas)
        p_feas_none["weights"] = {"sameSubjectPerDay": 0, "maxConsecutive": 0, "teacherGaps": 0, "firstPeriodFairness": 0}
        r1 = _solve_impl(SolveRequest(**p_feas_soft), _require_complete=True)
        r2 = _solve_impl(SolveRequest(**p_feas_none), _require_complete=True)
        self.assertEqual(r1["status"], "feasible")
        self.assertEqual(r2["status"], "feasible")

        # Infeasible case: 2 sections, 5d x 6p (10 half-days), 4 labs/sec (8 blocks) + 6 elective periods (2 half-days -> 8 left? use 9 electives -> 3 half-days -> 7 left < 8 blocks)
        p_infeas = _build_grid_payload(days=[1, 2, 3, 4, 5], periods_per_day=6, lunch_after=3, n_sections=2, labs_per_section=4, lab_len=3, elective_periods=9, max_sections_in_labs=1, null_subject_ids=True)
        p_infeas_soft = copy.deepcopy(p_infeas)
        p_infeas_soft["weights"] = {"sameSubjectPerDay": 5, "maxConsecutive": 10, "teacherGaps": 8}
        p_infeas_none = copy.deepcopy(p_infeas)
        p_infeas_none["weights"] = {"sameSubjectPerDay": 0, "maxConsecutive": 0, "teacherGaps": 0}
        ri1 = _solve_impl(SolveRequest(**p_infeas_soft), _require_complete=True)
        ri2 = _solve_impl(SolveRequest(**p_infeas_none), _require_complete=True)
        self.assertEqual(ri1["status"], "infeasible")
        self.assertEqual(ri2["status"], "infeasible")

    def test_precheck_lab_section_limit_warning_standard_and_alternate_grids(self):
        # 1. Standard 6d x 6p lunch after P3: 12 labs, 8 electives, max 1 -> 9 of 12 half-days left -> WARNING (non-blocking)
        p_6x6 = _build_grid_payload(days=[1, 2, 3, 4, 5, 6], periods_per_day=6, lunch_after=3, n_sections=4, labs_per_section=3, lab_len=3, elective_periods=8, max_sections_in_labs=1)
        pc = precheck(p_6x6)
        self.assertTrue(pc["ok"], "Warning must NOT block Generate")
        check = next(c for c in pc["checks"] if c["code"] == "lab_section_limit")
        self.assertEqual(check["severity"], "warning")
        self.assertFalse(check["ok"])
        msg = check["items"][0]["message"]
        self.assertIn("Maximum sections in labs", msg)
        self.assertIn("12 lab blocks", msg)
        self.assertIn("9 of 12", msg)
        self.assertIn("max 1", msg)

        # 2. Alternate grid: 5 days, 7 periods, lunch after P4 (segments 4 + 3 = 10 half-days; slack=5 for 3-period labs)
        # With 8 electives: overflow = 8 - 5 = 3 -> loses ceil(3/3) = 1 half-day -> 9 half-days left!
        p_5x7_ok = _build_grid_payload(days=[1, 2, 3, 4, 5], periods_per_day=7, lunch_after=4, n_sections=3, labs_per_section=3, lab_len=3, elective_periods=8, max_sections_in_labs=1)
        pc_ok = precheck(p_5x7_ok)
        self.assertTrue(pc_ok["ok"])
        check_ok = next(c for c in pc_ok["checks"] if c["code"] == "lab_section_limit")
        self.assertTrue(check_ok["ok"], "9 lab blocks fit in 9 remaining half-days on 5d x 7p lunch after P4")

        # 12 lab blocks on 5d x 7p lunch after P4 with max 1 -> 9 of 10 half-days left -> WARNING, non-blocking
        p_5x7_warn = _build_grid_payload(days=[1, 2, 3, 4, 5], periods_per_day=7, lunch_after=4, n_sections=4, labs_per_section=3, lab_len=3, elective_periods=8, max_sections_in_labs=1)
        pc_warn = precheck(p_5x7_warn)
        self.assertTrue(pc_warn["ok"], "Warning must NOT block Generate on alternate grid")
        check_warn = next(c for c in pc_warn["checks"] if c["code"] == "lab_section_limit")
        self.assertEqual(check_warn["severity"], "warning")
        self.assertFalse(check_warn["ok"])
        nums = check_warn["items"][0]["numbers"]
        self.assertEqual(nums["labBlocks"], 12)
        self.assertEqual(nums["halfDays"], 10)
        self.assertEqual(nums["halfDaysLeft"], 9)
        self.assertEqual(nums["max"], 1)

        # 3. 2-period labs on 5d x 7p lunch after P4: morning (len 4) holds 2 labs, afternoon (len 3) holds 1 lab -> 15 slots, slack=5
        p_5x7_2p = _build_grid_payload(days=[1, 2, 3, 4, 5], periods_per_day=7, lunch_after=4, n_sections=4, labs_per_section=3, lab_len=2, elective_periods=8, max_sections_in_labs=1)
        facts_2p = lab_section_limit_facts(p_5x7_2p, 1)
        self.assertIsNotNone(facts_2p)
        self.assertEqual(facts_2p["labBlockLength"], 2)
        self.assertEqual(facts_2p["halfDays"], 15)
        self.assertEqual(facts_2p["halfDaysLeft"], 13)
        self.assertTrue(facts_2p["ok"])

    def test_generic_strict_rule_diagnosis_not_special_cased(self):
        # A completely different Strict rule (max_periods_per_day=1 for T0 who teaches 6 periods in 5 days)
        # must be diagnosed by trial relaxation with placesIfPreferred > 0 and placesIfIgnored > 0.
        p = _build_grid_payload(days=[1, 2, 3, 4, 5], periods_per_day=6, lunch_after=3, n_sections=1, labs_per_section=1, lab_len=3, elective_periods=0, max_sections_in_labs=2)
        # Assign T0 to 6 theory periods in 5 days so max_periods_per_day=1 strictly blocks placement
        t0_count = 0
        for task in p["tasks"]:
            if task["type"] == "theory" and t0_count < 6:
                task["teacherIds"] = ["T0"]
                t0_count += 1
        p["ruleSnapshot"] = [
            {
                "id": "rule-t0-daily-cap",
                "rule_code": "max_periods_per_day",
                "evaluator_key": "max_periods_per_day",
                "title": "Max 1 period/day for Teacher 0",
                "scope_type": "teacher",
                "scope_ref": "T0",
                "mode": "strict",
                "params": {"max": 1},
            }
        ]
        res = solve(SolveRequest(**p))
        rules = res.get("conflictingRules") or []
        hit = next((r for r in rules if r.get("id") == "rule-t0-daily-cap"), None)
        self.assertIsNotNone(hit, f"Expected generic strict rule in conflictingRules, got: {rules}")
        self.assertEqual(hit["mode"], "strict")
        self.assertGreater(hit["placesIfPreferred"], 0)
        self.assertGreater(hit["placesIfIgnored"], 0)

    def test_real_last_request_diagnosis_and_max2_zero_violations(self):
        path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "_last_request.json")
        if not os.path.exists(path):
            self.skipTest("_last_request.json not present")
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        r_asis = solve(SolveRequest(**raw))
        rules = r_asis.get("conflictingRules") or []
        hit = next((r for r in rules if r.get("label") == "Maximum sections in labs"), None)
        self.assertIsNotNone(hit, f"Expected Maximum sections in labs in conflictingRules, got: {rules}")
        self.assertEqual(hit["mode"], "strict")
        self.assertGreater(hit["placesIfPreferred"], 0)
        self.assertGreater(hit["placesIfIgnored"], 0)
        self.assertEqual(hit["numbers"]["labBlocks"], 12)
        self.assertEqual(hit["numbers"]["halfDaysLeft"], 9)
        self.assertEqual(hit["numbers"]["max"], 1)
        self.assertLess((r_asis.get("diagnosis") or {}).get("diagnosisTimeMs", 99999), 20000)
        self.assertTrue(any("Maximum sections in labs" in (d.get("label", "") + " " + d.get("message", "")) for d in r_asis.get("dataProblems", [])))

        # Relaxing ONLY max_sections_in_labs to max=2 produces 0 unplaced and 0 checker violations
        raw2 = copy.deepcopy(raw)
        for rule in raw2["ruleSnapshot"]:
            if rule.get("rule_code") == "max_sections_in_labs":
                rule["params"]["max"] = 2
        r_max2 = solve(SolveRequest(**raw2))
        self.assertEqual(r_max2["status"], "feasible")
        self.assertEqual(len(r_max2.get("notPlaced", [])), 0)
        chk = check_schedule(raw2, r_max2["events"], require_complete_grid=True)
        self.assertTrue(chk["ok"])
        self.assertEqual(len(chk["hardViolations"]), 0)


if __name__ == "__main__":
    unittest.main()
