import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from block_slots import allowed_start_slots, period_from_start_token, period_segments
from checker import check_schedule
from main import SolveRequest, solve
from precheck import precheck


def lab_fixture(periods_per_day, lunch_after):
    days = [1]
    slots = [[1, period] for period in range(1, periods_per_day + 1)]
    tasks = [{
        "key": "A:CNS-LAB",
        "classIds": ["A"],
        "subjectCode": "CNSL",
        "subjectName": "CNS Lab",
        "type": "lab",
        "teacherIds": ["TL"],
        "secondPersonOptions": ["TA"],
        "requiresAssistant": True,
        "periodCount": 3,
        "roomIds": ["LAB"],
        "roomGroups": [["LAB"]],
    }]
    teachers = [
        {"id": "TL", "name": "Lab Teacher", "availableSlots": slots, "maxPerWeek": 30},
        {"id": "TA", "name": "Lab Assistant", "availableSlots": slots, "maxPerWeek": 30},
    ]
    for index in range(periods_per_day - 3):
        teacher_id = f"T{index}"
        tasks.append({"key": f"A:THEORY-{index}", "classIds": ["A"],
                      "subjectName": f"Theory {index}", "type": "theory",
                      "teacherIds": [teacher_id], "periodCount": 1, "roomIds": ["R"]})
        teachers.append({"id": teacher_id, "availableSlots": slots, "maxPerWeek": 30})
    return SolveRequest(
        years=[{"year": 3, "periodsPerDay": periods_per_day, "lunchAfter": lunch_after,
                "days": days, "excludedSlots": []}],
        classes=[{"id": "A", "name": "III A", "year": 3, "days": days,
                  "periodsPerDay": periods_per_day, "lunchAfter": lunch_after,
                  "excludedSlots": [], "allowedRoomIds": ["R"]}],
        tasks=tasks,
        teachers=teachers,
        rooms=[{"id": "R", "type": "classroom", "active": True, "capacity": 80, "year": 3},
               {"id": "LAB", "type": "lab", "active": True, "capacity": 80}],
        timeLimitSeconds=3,
        randomSeed=7,
    )


class BlockSlotTests(unittest.TestCase):
    def test_period_segments_split_at_lunch_and_excluded_breaks(self):
        self.assertEqual(period_segments({"periodsPerDay": 6, "lunchAfter": 3}, 1),
                         [[1, 2, 3], [4, 5, 6]])
        self.assertEqual(period_segments({"periodsPerDay": 7, "lunchAfter": 2,
                                          "excludedSlots": [{"day": 1, "period": 5}]}, 1),
                         [[1, 2], [3, 4], [6, 7]])
        self.assertEqual(allowed_start_slots(3, [[1, 2, 3], [4, 5, 6, 7]]), [1, 4, 5])

    def test_solver_outputs_validate_for_six_and_seven_period_grids(self):
        for periods_per_day in (6, 7):
            for lunch_after in range(1, periods_per_day):
                with self.subTest(periods_per_day=periods_per_day, lunch_after=lunch_after):
                    payload = lab_fixture(periods_per_day, lunch_after)
                    result = solve(payload)
                    self.assertEqual(result["status"], "feasible", result)
                    self.assertFalse(result.get("notPlaced"), result.get("notPlaced"))
                    report = check_schedule(payload.model_dump(), result["events"])
                    self.assertTrue(report["ok"], report["hardViolations"])
                    lab = next(event for event in result["events"] if event["type"] == "lab")
                    self.assertIn(lab["period"], allowed_start_slots(
                        3, period_segments(payload.classes[0], 1)))
                    self.assertTrue(report["ok"], "a 3-period lab must not cross lunch or a break")

    def test_lab_longer_than_every_segment_is_a_precheck_blocker(self):
        payload = {
            "years": [{"year": 3, "periodsPerDay": 5, "lunchAfter": 2,
                       "days": [1], "excludedSlots": [{"day": 1, "period": 5}]}],
            "classes": [{"id": "A", "name": "III A", "year": 3, "days": [1],
                         "periodsPerDay": 5, "lunchAfter": 2,
                         "excludedSlots": [{"day": 1, "period": 5}]}],
            "tasks": [{"key": "A:CNS-LAB", "classIds": ["A"], "subjectName": "CNS Lab",
                       "subjectCode": "CNSL", "type": "lab", "periodCount": 3}],
        }
        report = precheck(payload)
        check = next(item for item in report["checks"] if item["code"] == "block_start_fit")
        self.assertFalse(check["ok"])
        self.assertIn("CNS Lab", check["items"][0]["message"])
        self.assertIn("3 consecutive periods", check["items"][0]["message"])
        self.assertIn("segment lengths", check["items"][0]["message"].lower())

    def test_configured_lab_start_is_used_by_solver_and_validator(self):
        payload = lab_fixture(6, 3)
        payload.ruleSnapshot = [{"id": "LAB-START", "rule_code": "lab_start_slots",
                                 "evaluator_key": "lab_start_slots", "title": "Allowed lab starts",
                                 "mode": "preferred", "params": {"starts": ["1", "5"]}}]
        payload.previous = [{"taskKey": "A:CNS-LAB", "day": 1, "period": 4}]
        payload.weights = {"stability": 1000}
        result = solve(payload)
        self.assertEqual(result["status"], "feasible", result)
        lab = next(event for event in result["events"] if event["type"] == "lab")
        self.assertEqual(lab["period"], 1)
        report = check_schedule(payload.model_dump(), result["events"])
        self.assertTrue(report["ok"], report["hardViolations"])

    def test_noon_is_period_four_and_checker_errors_keep_course_context(self):
        settings = {"periodsPerDay": 6, "lunchAfter": 3, "firstPeriodStart": "08:40",
                    "periodLength": 50, "lunchDuration": 50}
        self.assertEqual(period_from_start_token("12:00", settings), 4)
        self.assertEqual(period_from_start_token("12:50", settings), 5)

        payload = lab_fixture(6, 3)
        payload.ruleSnapshot = [{"id": "LAB-START", "rule_code": "lab_start_slots",
                                 "evaluator_key": "lab_start_slots", "title": "Allowed lab starts",
                                 "mode": "strict", "params": {"starts": [1]}}]
        report = check_schedule(payload.model_dump(), [{
            "key": "A:CNS-LAB", "classIds": ["A"], "subjectName": "CNS Lab",
            "subjectCode": "CNSL", "type": "lab", "day": 1, "period": 4,
            "periodCount": 3, "teacherIds": ["TL", "TA"], "roomIds": ["LAB"],
        }])
        issue = next(item for item in report["hardViolations"] if item.get("code") == "lab_start_slots")
        self.assertEqual(issue["subjectName"], "CNS Lab")
        self.assertEqual(issue["sectionNames"], ["III A"])
        self.assertIn("Rules and checks", issue["settingLabel"])
        self.assertIn("CNS Lab", issue["reason"])

    def test_continuous_blocks_use_the_same_segments(self):
        payload = lab_fixture(7, 2)
        block = payload.tasks[0]
        block.update({"type": "continuous", "subjectName": "Project Block",
                      "teacherIds": ["TL"], "roomIds": ["R"]})
        block.pop("secondPersonOptions", None)
        block.pop("requiresAssistant", None)
        block.pop("roomGroups", None)
        result = solve(payload)
        self.assertEqual(result["status"], "feasible", result)
        self.assertFalse(result.get("notPlaced"), result.get("notPlaced"))
        report = check_schedule(payload.model_dump(), result["events"])
        self.assertTrue(report["ok"], report["hardViolations"])
        event = next(event for event in result["events"] if event["type"] == "continuous")
        self.assertIn(event["period"], allowed_start_slots(
            3, period_segments(payload.classes[0], 1)))


if __name__ == "__main__":
    unittest.main(verbosity=2)
