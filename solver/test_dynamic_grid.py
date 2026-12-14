import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from main import SolveRequest, solve
from precheck import precheck


def full_grid_fixture(day_count, periods_per_day, excluded_slots=None):
    days = list(range(1, day_count + 1))
    classes = [
        {"id": section, "name": f"Fixture {section}", "year": 1, "days": days,
         "periodsPerDay": periods_per_day, "excludedSlots": excluded_slots or []}
        for section in ("A", "B")
    ]
    excluded = {tuple(map(int, slot)) for slot in (excluded_slots or [])}
    tasks = []
    teachers = []
    target = day_count * periods_per_day - len(excluded)
    available_cells = [(day, period) for day in days
                       for period in range(1, periods_per_day + 1)
                       if (day, period) not in excluded]
    for index in range(target):
        teacher_id = f"T{index}"
        day, period = available_cells[index]
        tasks.append({"key": f"SUBJECT-{index}", "classIds": ["A", "B"],
                      "subjectName": f"Subject {index}", "teacherIds": [teacher_id],
                      "periodCount": 1, "type": "theory", "fixedDay": day,
                      "fixedPeriod": period})
        teachers.append({"id": teacher_id, "availableSlots": [[day, period]
                        for day in days for period in range(1, periods_per_day + 1)],
                         "maxPerWeek": target, "firstPeriodLimit": target})
    return SolveRequest(classes=classes, tasks=tasks, teachers=teachers,
                        timeLimitSeconds=10, randomSeed=42)


class DynamicGridTests(unittest.TestCase):
    def assert_grid_filled(self, day_count, periods_per_day, excluded_slots=None):
        payload = full_grid_fixture(day_count, periods_per_day, excluded_slots)
        result = solve(payload)
        self.assertEqual(result["status"], "feasible", result)
        self.assertFalse(result.get("notPlaced"), result.get("notPlaced"))
        self.assertTrue(result["precheck"]["ok"], result["precheck"])
        expected = {(day, period) for day in range(1, day_count + 1)
                    for period in range(1, periods_per_day + 1)}
        expected.difference_update(tuple(map(int, slot)) for slot in (excluded_slots or []))
        for section_id in ("A", "B"):
            actual = {(event["day"], event["period"]) for event in result["events"]
                      if section_id in event["classIds"]}
            self.assertEqual(actual, expected, f"section {section_id}")

    def test_five_days_seven_periods_fills_both_sections(self):
        self.assert_grid_filled(5, 7)

    def test_six_days_five_periods_fills_both_sections(self):
        self.assert_grid_filled(6, 5)

    def test_configured_non_teaching_cell_is_removed_from_capacity(self):
        self.assert_grid_filled(5, 7, [[1, 1]])
        check = precheck({"classes": [{"id": "A", "days": [1, 2],
                                       "periodsPerDay": 5, "excludedSlots": [{"day": 2, "period": 5}]}],
                          "tasks": [{"classIds": ["A"], "periodCount": 9}]})
        section = check["checks"][0]["items"][0]
        self.assertEqual(section["target"], 9)
        self.assertTrue(section["ok"])

    def test_non_counted_library_occupies_a_cell_but_reduces_teaching_total(self):
        payload = full_grid_fixture(6, 6)
        library = payload.tasks[-1]
        library.update({"type": "library", "subjectName": "Library",
                        "teacherIds": [], "countsTowardTotal": False})
        result = solve(payload)
        self.assertEqual(result["status"], "feasible", result)
        self.assertFalse(result.get("notPlaced"), result.get("notPlaced"))
        self.assertEqual(len(result["events"]), 36)
        for section in ("A", "B"):
            row = next(item for item in result["precheck"]["checks"][0]["items"]
                       if item["sectionId"] == section)
            self.assertEqual(row["target"], 35)
            self.assertEqual(row["periods"], 35)

    def test_small_edit_re_solve_keeps_the_grid_full(self):
        payload = full_grid_fixture(5, 7)
        first = solve(payload)
        self.assertEqual(first["status"], "feasible", first)
        first_cell = (payload.tasks[0]["fixedDay"], payload.tasks[0]["fixedPeriod"])
        second_cell = (payload.tasks[1]["fixedDay"], payload.tasks[1]["fixedPeriod"])
        payload.tasks[0]["fixedDay"], payload.tasks[0]["fixedPeriod"] = second_cell
        payload.tasks[1]["fixedDay"], payload.tasks[1]["fixedPeriod"] = first_cell
        edited = solve(payload)
        self.assertEqual(edited["status"], "feasible", edited)
        self.assertFalse(edited.get("notPlaced"), edited.get("notPlaced"))
        self.assertEqual(len(edited["events"]), 35)
        self.assertTrue(edited["precheck"]["ok"])

    def test_different_department_grid_with_a_lab_pair_is_fully_placed(self):
        payload = full_grid_fixture(6, 5)
        payload.tasks = payload.tasks[3:]
        payload.tasks.append({"key": "ECE:COMM-LAB", "classIds": ["A", "B"],
                              "subjectName": "ECE Communications Lab", "type": "lab",
                              "teacherIds": ["TL"], "secondPersonOptions": ["TA"],
                              "periodCount": 3, "roomIds": ["LAB1", "LAB2"],
                              "roomGroups": [["LAB1", "LAB2"]], "batchSize": 60,
                              "fixedDay": 1, "fixedPeriod": 1})
        all_slots = [[day, period] for day in range(1, 7) for period in range(1, 6)]
        payload.teachers.extend([{"id": teacher, "availableSlots": all_slots,
                                  "maxPerWeek": 3, "firstPeriodLimit": 3}
                                 for teacher in ("TL", "TA")])
        payload.rooms = [{"id": room, "active": True, "type": "lab", "capacity": 60}
                         for room in ("LAB1", "LAB2")]
        result = solve(payload)
        self.assertEqual(result["status"], "feasible", result)
        self.assertFalse(result.get("notPlaced"), result.get("notPlaced"))
        self.assertEqual(sum(event["periodCount"] for event in result["events"]), 30)
        self.assertTrue(result["precheck"]["ok"], result["precheck"])
        lab = next(event for event in result["events"] if event["type"] == "lab")
        self.assertEqual(set(lab["labRoomIds"]), {"LAB1", "LAB2"})
        for section in ("A", "B"):
            actual = {(event["day"], event["period"] + offset)
                      for event in result["events"] if section in event["classIds"]
                      for offset in range(event["periodCount"])}
            self.assertEqual(actual, {(day, period) for day in range(1, 7)
                                      for period in range(1, 6)})


if __name__ == "__main__":
    unittest.main()
