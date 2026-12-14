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
