import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from main import SolveRequest, solve


class LabRoomGroupTests(unittest.TestCase):
    def test_lab_uses_both_members_of_configured_pair(self):
        payload = SolveRequest(
            classes=[{"id": "section-a", "name": "II A", "year": 2, "periodsPerDay": 6, "lunchAfter": 3, "days": [1]}],
            tasks=[{"key": "dbms-lab-a", "classIds": ["section-a"], "subjectName": "DBMS Lab", "type": "lab",
                    "teacherIds": ["main"], "secondPersonOptions": ["assistant"], "periodCount": 3,
                    "roomGroups": [["lab-1", "lab-2"]], "roomIds": ["lab-1", "lab-2"], "batchSize": 40}],
            teachers=[{"id": "main", "availableSlots": [[1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6]]},
                      {"id": "assistant", "availableSlots": [[1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6]]}],
            rooms=[{"id": "lab-1", "type": "lab", "capacity": 60}, {"id": "lab-2", "type": "lab", "capacity": 60}],
            timeLimitSeconds=2,
        )
        result = solve(payload)
        self.assertEqual(result["status"], "feasible")
        self.assertFalse(result.get("notPlaced"))
        self.assertEqual(result["events"][0]["labRoomIds"], ["lab-1", "lab-2"])


if __name__ == "__main__":
    unittest.main()
