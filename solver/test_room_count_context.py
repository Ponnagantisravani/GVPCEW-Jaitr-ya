import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from room_count import evaluate_room_count


class CollegeRoomPlanContextTests(unittest.TestCase):
    def test_one_year_run_uses_college_n_but_caps_plan_to_assigned_rooms(self):
        payload = {
            "classes": [
                {"id": f"iii-{section}", "year": 3, "periodsPerDay": 6, "days": [1, 2, 3, 4, 5, 6]}
                for section in "ABCD"
            ],
            "rooms": [
                {"id": f"room-{index}", "type": "classroom", "active": True, "year": 3}
                for index in range(4)
            ],
            "roomCountRule": "n_minus_2",
            "roomPoolSettings": {"roomCountRule": "n_minus_2", "allowBorrow": False},
            "roomCountContext": {"collegeSectionCount": 14, "selectedSectionCount": 4},
        }
        result = evaluate_room_count(payload)
        self.assertEqual(result["classesCount"], 14)
        self.assertEqual(result["selectedClassesCount"], 4)
        self.assertEqual(result["policyRooms"], 12)
        self.assertEqual(result["plannedRooms"], 4)
        self.assertEqual(result["activeRooms"], 4)
        self.assertTrue(result["ok"])

    def test_strict_n_minus_two_still_limits_a_shared_pool_when_it_is_available(self):
        payload = {
            "classes": [{"id": f"section-{index}", "year": 3, "periodsPerDay": 6, "days": [1]} for index in range(4)],
            "rooms": [{"id": f"room-{index}", "type": "classroom", "active": True} for index in range(14)],
            "roomCountRule": "n_minus_2",
            "roomPoolSettings": {"roomCountRule": "n_minus_2"},
            "roomCountContext": {"collegeSectionCount": 14},
        }
        result = evaluate_room_count(payload)
        self.assertEqual(result["policyRooms"], 12)
        self.assertEqual(result["plannedRooms"], 12)
        self.assertEqual(result["extraRooms"], 2)


if __name__ == "__main__":
    unittest.main()
