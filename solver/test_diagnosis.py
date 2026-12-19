import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from main import SolveRequest, solve
from suggestions import decide_suggestion


def impossible_first_hour_fixture(best_effort=False):
    return SolveRequest(
        classes=[{"id": "A", "name": "CSE-A", "year": 3, "days": [1, 2], "periodsPerDay": 6},
                 {"id": "B", "name": "CSE-B", "year": 3, "days": [1, 2], "periodsPerDay": 6}],
        tasks=[{"key": "A1", "fixedKey": "A1", "classIds": ["A"], "subjectId": "S1", "subjectName": "Subject 1", "teacherIds": ["T"], "periodCount": 1, "type": "theory"},
               {"key": "B1", "fixedKey": "B1", "classIds": ["B"], "subjectId": "S2", "subjectName": "Subject 2", "teacherIds": ["T"], "periodCount": 1, "type": "theory"}],
        teachers=[{"id": "T", "name": "Fixture Teacher", "availableSlots": [[1, p] for p in range(1, 7)] + [[2, p] for p in range(1, 7)],
                   "maxPerWeek": 12, "maxPerDay": 6, "firstPeriodLimit": 1,
                   "firstHourRule": {"key": "teacher-T-first-hour", "label": "Fixture Teacher first-hour limit", "mode": "strict",
                                     "weight": 1000, "relaxations": [{"kind": "raise_limit", "teacherId": "T", "from": 1, "to": 2}]}}],
        rooms=[], fixedEvents=[{"key": "A1", "day": 1, "period": 1}, {"key": "B1", "day": 2, "period": 1}],
        timeLimitSeconds=3, randomSeed=42, bestEffort=best_effort)


class DiagnosisTests(unittest.TestCase):
    def test_first_hour_limit_does_not_restrict_other_periods(self):
        result = solve(SolveRequest(
            classes=[{"id": "A", "name": "CSE-A", "year": 3, "days": [1], "periodsPerDay": 6}],
            tasks=[{"key": f"T{i}", "classIds": ["A"], "subjectName": f"Subject {i}", "teacherIds": ["T"], "periodCount": 1, "type": "theory"} for i in range(2)],
            teachers=[{"id": "T", "availableSlots": [[1, p] for p in range(1, 7)], "maxPerWeek": 6, "firstPeriodLimit": 1}],
            timeLimitSeconds=3,
        ))
        self.assertFalse(result.get("notPlaced"), result.get("notPlaced"))
        self.assertEqual(len(result["events"]), 2)
        self.assertTrue(any(event["period"] > 1 for event in result["events"]))

    def test_first_hour_limit_can_be_set_to_seven(self):
        result = solve(SolveRequest(
            classes=[{"id": "A", "name": "CSE-A", "year": 3, "days": list(range(1, 8)), "periodsPerDay": 6}],
            tasks=[{"key": f"T{i}", "classIds": ["A"], "fixedDay": i, "fixedPeriod": 1, "subjectName": f"Subject {i}", "teacherIds": ["T"], "periodCount": 1, "type": "theory"} for i in range(1, 8)],
            teachers=[{"id": "T", "availableSlots": [[day, 1] for day in range(1, 8)], "maxPerWeek": 7, "firstPeriodLimit": 7}],
            timeLimitSeconds=3,
        ))
        self.assertFalse(result.get("notPlaced"), result.get("notPlaced"))
        self.assertEqual(len(result["events"]), 7)

    def test_infeasible_has_verified_relaxation_under_five_seconds(self):
        started = time.monotonic()
        result = solve(impossible_first_hour_fixture())
        wall = time.monotonic() - started
        self.assertEqual(result["status"], "infeasible", result)
        self.assertLess(wall, 5)
        self.assertTrue(result["conflictingRules"])
        self.assertTrue(any("Fixture Teacher" in row["label"] for row in result["conflictingRules"]))
        self.assertTrue(result["suggestions"])
        self.assertTrue(result["suggestions"][0]["verified"])
        self.assertIn("cost", result["suggestions"][0])

    def test_partial_placement_runs_complete_grid_assumption_diagnosis(self):
        result = solve(SolveRequest(
            classes=[{"id": "A", "name": "3 A", "year": 3, "days": [1], "periodsPerDay": 6}],
            tasks=[{"key": "ONLY_P1", "classIds": ["A"], "subjectName": "CNS", "subjectCode": "24ct00", "teacherIds": ["T"], "periodCount": 1, "type": "theory"}],
            teachers=[{"id": "T", "name": "Fixture Teacher", "availableSlots": [[1, 1]], "maxPerWeek": 6, "firstPeriodLimit": 0,
                       "firstHourRule": {"ruleId": "cap-rule", "label": "Fixture Teacher: no first hour", "mode": "strict"}}],
            timeLimitSeconds=2,
        ))
        self.assertEqual(result["status"], "feasible", result)
        self.assertEqual(len(result["notPlaced"]), 1)
        self.assertEqual(result["diagnosis"]["status"], "rule_conflict")
        self.assertTrue(any(rule["id"] == "cap-rule" for rule in result["diagnosis"]["conflictingRules"]))
        self.assertGreaterEqual(result["diagnosis"]["diagnosisTimeMs"], 0)

    def test_trial_relaxations_reuse_model_and_measure_preferred_and_ignored(self):
        payload=SolveRequest(
            classes=[{"id":"A","name":"3 A","year":3,"days":[1],"periodsPerDay":6}],
            tasks=[{"key":"ONLY_P1","classIds":["A"],"subjectName":"CNS","teacherIds":["T"],"periodCount":1,"type":"theory"}],
            teachers=[{"id":"T","name":"Fixture Teacher","availableSlots":[[1,1]],"maxPerWeek":6,"firstPeriodLimit":0,
                       "firstHourRule":{"ruleId":"cap-rule","label":"Fixture Teacher: no first hour","mode":"strict","weight":1000}}],
            timeLimitSeconds=1,diagnosticBaselineKeys=["ONLY_P1"])
        result=solve(payload,_use_assumptions=True,_trial_rules=True)
        self.assertEqual(result["tested"],1,result)
        self.assertEqual(result["productive"],1,result)
        self.assertEqual(result["trials"][0]["id"],"cap-rule")
        self.assertEqual(result["trials"][0]["classesFreed"],1)
        self.assertEqual(result["trials"][0]["ignoredFreed"],1)

    def test_room_plan_preferred_and_ignored_keep_physical_room_limit(self):
        def fixture(mode):
            return SolveRequest(
                classes=[{"id":"A","name":"III CSE A","year":3,"days":[1],"periodsPerDay":6},
                         {"id":"B","name":"III CSE B","year":3,"days":[1],"periodsPerDay":6}],
                tasks=[{"key":"A1","classIds":["A"],"subjectName":"Subject A","teacherIds":["TA"],"fixedDay":1,"fixedPeriod":1,"periodCount":1,"type":"theory"},
                       {"key":"B1","classIds":["B"],"subjectName":"Subject B","teacherIds":["TB"],"fixedDay":1,"fixedPeriod":1,"periodCount":1,"type":"theory"}],
                teachers=[{"id":"TA","availableSlots":[[1,1]],"maxPerWeek":1},{"id":"TB","availableSlots":[[1,1]],"maxPerWeek":1}],
                rooms=[{"id":"R1","type":"classroom","year":3},{"id":"R2","type":"classroom","year":3}],
                roomCountRule="n_minus_2",roomCountContext={"collegeSectionCount":3},
                roomPoolSettings={"roomCountRule":"n_minus_2"},
                ruleSnapshot=[{"id":"room_count_rule","rule_code":"room_count_rule","evaluator_key":"room_count_rule","title":"Room plan n - 2","mode":mode,"weight":50}],
                roomPlanMode=mode,timeLimitSeconds=2,diagnose=False)
        strict=solve(fixture("strict"))
        preferred=solve(fixture("preferred"))
        ignored=solve(fixture("ignored"))
        self.assertEqual(len(strict.get("notPlaced",[])),1,strict)
        self.assertFalse(preferred.get("notPlaced"),preferred)
        self.assertFalse(ignored.get("notPlaced"),ignored)
        self.assertEqual(preferred["roomCount"]["activeRooms"],2)
        self.assertEqual(ignored["roomCount"]["activeRooms"],2)
        from checker import check_schedule
        preferred_check=check_schedule(fixture("preferred").model_dump(),preferred["events"],require_complete_grid=False)
        ignored_check=check_schedule(fixture("ignored").model_dump(),ignored["events"],require_complete_grid=False)
        self.assertTrue(preferred_check["ok"],preferred_check["hardViolations"])
        self.assertTrue(ignored_check["ok"],ignored_check["hardViolations"])
        physical_limited=fixture("ignored")
        physical_limited.rooms=[{"id":"R1","type":"classroom","year":3}]
        limited=solve(physical_limited)
        self.assertEqual(len(limited.get("notPlaced",[])),1,limited)
        self.assertTrue(any("day 1 P1" in row["message"] for row in limited["dataProblems"]),limited["dataProblems"])

    def test_one_year_without_college_context_uses_room_inventory_floor(self):
        from room_count import evaluate_room_count
        result=evaluate_room_count({
            "classes":[{"id":f"III-CSE-{section}","year":3,"days":[1,2,3,4,5,6],"periodsPerDay":6} for section in "ABCD"],
            "rooms":[{"id":f"R{i}","type":"classroom","year":3} for i in range(4)],
            "tasks":[],"roomCountRule":"n_minus_2","roomPoolSettings":{"room_count_rule":"n_minus_2"}})
        self.assertEqual(result["classesCountSource"],"assigned_room_inventory_fallback")
        self.assertEqual(result["classesCount"],6)
        self.assertEqual(result["plannedRooms"],4)

    def test_missing_lab_venues_returns_named_data_problem_and_failure_contract(self):
        payload=SolveRequest(
            classes=[{"id":f"S{section}","name":f"III CSE {section}","year":3,"days":[1,2],"periodsPerDay":6} for section in "ABCD"],
            tasks=[{"key":f"LAB{i}","classIds":[f"S{section}"],"subjectName":f"CNS Lab {i}","teacherIds":[f"T{i}"],"periodCount":3,"type":"lab","roomIds":[],"requiresAssistant":False} for i,section in enumerate("ABC",1)],
            teachers=[{"id":f"T{i}","name":f"Teacher {i}","availableSlots":[[day,p] for day in (1,2) for p in range(1,7)],"maxPerWeek":6} for i in range(1,4)],
            rooms=[{"id":f"R{i}","type":"classroom","year":3} for i in range(4)],
            roomCountRule="n_minus_2",roomCountContext={"collegeSectionCount":16},
            roomPoolSettings={"room_count_rule":"n_minus_2"},timeLimitSeconds=2)
        result=solve(payload)
        self.assertTrue(result["bestEffortAvailable"])
        self.assertEqual(len(result.get("notPlaced",[])),3)
        self.assertEqual(result["unplacedCount"],3)
        self.assertEqual(result["notPlacedGrouped"][0]["count"],3)
        self.assertTrue(result["dataProblems"],result)
        self.assertTrue(all("CNS Lab" in row["message"] for row in result["dataProblems"]),result["dataProblems"])
        self.assertTrue(result["notPlacedGrouped"])

    def test_segment_too_short_is_a_named_data_problem_after_solver_search(self):
        result=solve(SolveRequest(
            classes=[{"id":"A","name":"III CSE A","year":3,"days":[1],"periodsPerDay":4,"lunchAfter":2}],
            tasks=[{"key":"CNS-LAB","classIds":["A"],"subjectName":"CNS Lab","teacherIds":["T","TA"],"periodCount":3,"type":"lab","roomIds":["L1"],"requiresAssistant":True}],
            teachers=[{"id":tid,"name":tid,"availableSlots":[[1,p] for p in range(1,5)],"maxPerWeek":4} for tid in ("T","TA")],
            rooms=[{"id":"L1","type":"lab"}],timeLimitSeconds=1))
        self.assertEqual(len(result.get("notPlaced",[])),1,result)
        self.assertTrue(any(problem["id"].startswith("block-start-") and "CNS Lab" in problem["message"] for problem in result["dataProblems"]),result)
        self.assertEqual(result["diagnosis"]["status"],"data_problem")

    def test_hard_teacher_collision_is_data_not_a_relaxable_rule(self):
        result=solve(SolveRequest(
            classes=[{"id":"A","name":"III CSE A","days":[1],"periodsPerDay":1},{"id":"B","name":"III CSE B","days":[1],"periodsPerDay":1}],
            tasks=[{"key":"A1","classIds":["A"],"subjectName":"A subject","teacherIds":["T"],"fixedDay":1,"fixedPeriod":1,"periodCount":1,"type":"theory"},{"key":"B1","classIds":["B"],"subjectName":"B subject","teacherIds":["T"],"fixedDay":1,"fixedPeriod":1,"periodCount":1,"type":"theory"}],
            teachers=[{"id":"T","name":"Teacher T","availableSlots":[[1,1]],"maxPerWeek":2}],
            ruleSnapshot=[{"id":"teacher-clash","rule_code":"no_teacher_clash","title":"No teacher double booking","mode":"strict","hard":True,"can_ignore":False}],
            timeLimitSeconds=1))
        self.assertTrue(result.get("dataProblems"),result)
        self.assertFalse(any(row["id"]=="teacher-clash" for row in result.get("conflictingRules",[])))
        self.assertTrue(any("Teacher T" in row["message"] and "day 1 P1" in row["message"] for row in result["dataProblems"]),result["dataProblems"])

    def test_best_effort_relaxes_as_preference_and_returns_all_events(self):
        result = solve(impossible_first_hour_fixture(best_effort=True))
        self.assertEqual(result["status"], "feasible", result)
        self.assertTrue(result["bestEffort"])
        self.assertTrue(result["originalRulesKept"])
        self.assertEqual(len(result["events"]), 2)
        self.assertFalse(result["notPlaced"])
        self.assertTrue(result["brokenRules"])

    def test_accept_changes_one_rule_and_returns_audit_ignore_is_noop(self):
        payload = {"teachers": [{"id": "T1", "firstPeriodLimit": 1, "firstHourRule": {"limit": 1}},
                                {"id": "T2", "firstPeriodLimit": 2}]}
        suggestion = {"id": "S1", "ruleId": "R1", "kind": "raise_limit", "teacherId": "T1", "from": 1, "to": 2}
        accepted = decide_suggestion(payload, suggestion, accept=True, run_id="RUN", actor_id="COORD")
        self.assertEqual(accepted["payload"]["teachers"][0]["firstPeriodLimit"], 2)
        self.assertEqual(accepted["payload"]["teachers"][1]["firstPeriodLimit"], 2)
        self.assertEqual(accepted["audit"]["action"], "accept_suggestion")
        ignored = decide_suggestion(payload, suggestion, accept=False)
        self.assertEqual(ignored["payload"], payload)
        self.assertFalse(ignored["changed"])
        self.assertIsNone(ignored["audit"])


if __name__ == "__main__":
    unittest.main()
