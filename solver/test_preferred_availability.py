import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from main import SolveRequest, solve


class PreferredAvailabilityTests(unittest.TestCase):
    def payload(self, mode):
        return SolveRequest(
            classes=[{"id": "section-a", "name": "II A", "year": 2, "periodsPerDay": 6,
                      "lunchAfter": 3, "days": [1]}],
            tasks=[{"key": "theory-a", "classIds": ["section-a"], "subjectName": "Theory",
                    "type": "theory", "teacherIds": ["teacher-a"], "periodCount": 1}],
            teachers=[{"id": "teacher-a", "availableSlots": [], "availabilityMode": mode}],
            timeLimitSeconds=1,
        )

    def test_preferred_availability_can_give_way_but_strict_cannot(self):
        preferred = solve(self.payload("preferred"))
        strict = solve(self.payload("strict"))
        self.assertEqual(preferred["status"], "feasible")
        self.assertFalse(preferred.get("notPlaced"))
        self.assertTrue(strict.get("notPlaced"))


if __name__ == "__main__":
    unittest.main()
