import sys
import unittest

sys.path.insert(0, str(__import__('pathlib').Path(__file__).parent))
from precheck import precheck
from room_count import evaluate_room_count


class PrecheckTests(unittest.TestCase):
    def test_sections_short_and_over_are_reported(self):
        payload = {"classes": [{"id": "A", "name": "CSE-A"}, {"id": "B", "name": "CSE-B"}],
                   "tasks": [{"key": f"a{i}", "classIds": ["A"], "periodCount": 1, "type": "theory", "teacherIds": ["T"]} for i in range(34)] +
                            [{"key": f"b{i}", "classIds": ["B"], "periodCount": 1, "type": "theory", "teacherIds": ["T"]} for i in range(38)],
                   "teachers": [{"id": "T", "name": "Teacher"}]}
        result = precheck(payload)
        rows = {row["sectionId"]: row for row in result["checks"][0]["items"]}
        self.assertEqual(rows["A"]["delta"], -2)
        self.assertEqual(rows["B"]["delta"], 2)
        self.assertIn("short by 2", rows["A"]["message"])
        self.assertIn("over by 2", rows["B"]["message"])

    def test_n_minus_1_fixes_four_sections_with_three_rooms_and_twelve_lab_blocks(self):
        classes = [
            {"id": f"III-{section}", "name": f"Year III {section}", "periodsPerDay": 6,
             "lunchAfter": 3, "days": [1, 2, 3, 4, 5, 6]}
            for section in "ABCD"
        ]
        rooms = [{"id": f"room-{i}", "type": "classroom", "active": True} for i in range(3)]
        lab_rooms = [{"id": f"lab-{i}", "type": "lab", "capacity": 60, "active": True} for i in range(2)]
        tasks = [{"key": f"lab-{i}", "type": "lab", "periodCount": 3,
                  "roomIds": ["lab-0", "lab-1"], "roomGroups": [["lab-0", "lab-1"]]} for i in range(12)]
        venues = [{"id": "lab-venue", "roomIds": ["lab-0", "lab-1"], "sectionsAtTime": 1, "active": True}]
        payload = {"classes": classes, "rooms": rooms + lab_rooms, "tasks": tasks,
                   "labVenues": venues, "roomCountRule": "n_minus_2"}

        strict = evaluate_room_count(payload)
        self.assertFalse(strict["ok"])
        self.assertEqual(strict["requiredLabBlocks"], 24)
        self.assertEqual(strict["suppliedLabBlocks"], 12)
        self.assertIn("use_n_minus_1", [item["code"] for item in strict["remedies"]])

        relaxed = evaluate_room_count({**payload, "roomCountRule": "n_minus_1"})
        self.assertTrue(relaxed["ok"])
        self.assertEqual(relaxed["requiredLabBlocks"], 12)

    def test_n_minus_1_accepts_per_section_other_away_blocks(self):
        classes = [
            {"id": f"III-{section}", "name": f"Year III {section}", "year": 3,
             "periodsPerDay": 6, "lunchAfter": 3, "days": [1, 2, 3, 4, 5, 6]}
            for section in "ABCD"
        ]
        rooms = [{"id": f"room-{i}", "type": "classroom", "active": True, "years": [3]} for i in range(4)]
        payload = {
            "classes": classes,
            "rooms": rooms,
            "tasks": [],
            "roomCountRule": "n_minus_1",
            "otherAwayBlocks": {f"III-{section}": 3 for section in "ABCD"},
        }

        result = evaluate_room_count(payload)

        self.assertTrue(result["ok"], result["message"])
        self.assertEqual(result["classesCount"], 4)
        self.assertEqual(result["plannedRooms"], 3)
        self.assertEqual(result["assignedRooms"], 4)
        self.assertEqual(result["requiredLabBlocks"], 12)
        self.assertEqual(result["suppliedOtherAwayBlocks"], 12)
        self.assertEqual(result["suppliedLabBlocks"], 12)
        self.assertEqual(result["shortfallBlocks"], 0)
        for expected in ("classes 4", "planned rooms 3", "assigned rooms 4", "required blocks 12", "supplied blocks 12", "shortfall 0"):
            self.assertIn(expected, result["message"])

    def test_n_minus_1_room_report_shows_shortfall_numbers(self):
        classes = [{"id": str(i), "year": 3, "periodsPerDay": 6, "lunchAfter": 3, "days": [1, 2, 3, 4, 5, 6]} for i in range(4)]
        rooms = [{"id": f"room-{i}", "type": "classroom", "active": True, "years": [3]} for i in range(3)]
        result = evaluate_room_count({"classes": classes, "rooms": rooms, "tasks": [], "roomCountRule": "n_minus_1"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["shortfallBlocks"], 12)
        self.assertIn("classes 4, planned rooms 3, assigned rooms 3, required blocks 12, supplied blocks 0, shortfall 12", result["message"])

    def test_n_minus_1_does_not_hide_hod_period_total_blocker(self):
        classes = [
            {"id": f"III-{section}", "name": f"Year III {section}", "periodsPerDay": 6,
             "lunchAfter": 3, "days": [1, 2, 3, 4, 5, 6]}
            for section in "ABCD"
        ]
        rooms = [{"id": f"room-{i}", "type": "classroom", "active": True} for i in range(3)]
        lab_rooms = [{"id": f"lab-{i}", "type": "lab", "capacity": 60, "active": True} for i in range(2)]
        tasks = [
            {"key": f"lab-{i}", "type": "lab", "periodCount": 3, "classIds": [f"III-{section}"],
             "roomIds": ["lab-0", "lab-1"], "roomGroups": [["lab-0", "lab-1"]]}
            for section in "ABCD" for i in range(3)
        ]
        venues = [{"id": "lab-venue", "roomIds": ["lab-0", "lab-1"], "sectionsAtTime": 1, "active": True}]
        payload = {"classes": classes, "rooms": rooms + lab_rooms, "tasks": tasks,
                   "labVenues": venues, "roomCountRule": "n_minus_1"}

        result = precheck(payload)

        totals_check = next(check for check in result["checks"] if check["code"] == "section_period_totals")
        self.assertFalse(totals_check["ok"])
        self.assertTrue(all(item["delta"] < 0 for item in totals_check["items"]))
        room_check = next(check for check in result["checks"] if check["code"] == "room_count_rule")
        self.assertTrue(room_check["ok"])

    def test_elective_courses_share_period_total_and_detect_duplicate_teachers(self):
        payload = {
            "classes": [{"id":"A","name":"III A","periodsPerDay":6,"lunchAfter":3,"days":[1]}],
            "teachers": [{"id":"T1","name":"Faculty One"}],
            "tasks": [
                {"key":"course-1","type":"elective","classIds":["A"],"teacherIds":["T1"],"periodCount":1,"alignmentKey":f"pe-2:p{i}"}
                for i in range(1,5)
            ] + [
                {"key":f"course-2-{i}","type":"elective","classIds":["A"],"teacherIds":["T1"],"periodCount":1,"alignmentKey":f"pe-2:p{i}"}
                for i in range(1,5)
            ],
            "electiveBlocks": [{"id":"pe-2","name":"PE-2","periodsPerWeek":4,"sameTimeForAllSections":True,
                "courses":[{"id":"one","name":"Course one","code":"C1","assignments":{"A":["T1"]}},
                           {"id":"two","name":"Course two","code":"C2","assignments":{"A":["T1"]}}]}],
        }
        result = precheck(payload)
        totals = next(check for check in result["checks"] if check["code"]=="section_period_totals")
        self.assertEqual(totals["items"][0]["periods"],4)
        block_check=next(check for check in result["checks"] if check["code"]=="elective_block_integrity")
        self.assertFalse(block_check["ok"])
        self.assertTrue(any("more than one course" in item["message"] for item in block_check["items"]))

    def test_elective_options_count_once_even_when_option_tasks_have_other_types(self):
        payload = {
            "classes": [{"id": "A", "name": "III A", "periodsPerDay": 6, "lunchAfter": 3, "days": [1]}],
            "tasks": [
                {"key": "theory-option", "type": "theory", "subjectCode": "OE-A", "subjectName": "OE option A", "classIds": ["A"], "periodCount": 4, "electiveBlockId": "oe2"},
                {"key": "lab-option", "type": "lab", "subjectCode": "OE-B", "subjectName": "OE option B", "classIds": ["A"], "periodCount": 4, "electiveBlockId": "oe2"},
                {"key": "core", "type": "theory", "subjectCode": "C1", "subjectName": "Core", "classIds": ["A"], "periodCount": 27},
            ],
            "electiveBlocks": [{"id": "oe2", "name": "OE2", "periodsPerWeek": 4, "sections": [{"id": "A"}], "courses": [{"code": "OE-A"}, {"code": "OE-B"}]}],
        }
        result = precheck(payload)
        row = result["checks"][0]["items"][0]
        self.assertEqual(row["periods"], 31)
        self.assertEqual(row["breakdown"], {"core": 27, "labs": 0, "softSkills": 0, "electives": 4})
        self.assertEqual(sum(entry["periods"] for entry in row["countedRows"] if entry["source"] == "elective block"), 4)
        self.assertEqual(len(row["excludedRows"]), 2)
        self.assertIn("has 31 = core 27 + labs 0 + soft skills 0 + electives 4", row["message"])

    def test_iii_cse_four_sections_total_35_with_two_shared_elective_blocks(self):
        classes = [{"id": section, "name": f"III {section}", "periodsPerDay": 6, "days": [1, 2, 3, 4, 5, 6], "excludedSlots": [[1, 6]]} for section in "ABCD"]
        tasks = []
        for section in "ABCD":
            tasks.extend([
                {"key": f"{section}:core", "classIds": [section], "subjectName": "Core theory", "type": "theory", "periodCount": 15, "teacherIds": ["T1"]},
                {"key": f"{section}:lab-cns", "classIds": [section], "subjectName": "CNS Lab", "type": "lab", "periodCount": 3, "teacherIds": ["T2"]},
                {"key": f"{section}:lab-oose", "classIds": [section], "subjectName": "OOSE Lab", "type": "lab", "periodCount": 3, "teacherIds": ["T3"]},
                {"key": f"{section}:lab-ml", "classIds": [section], "subjectName": "ML Lab", "type": "lab", "periodCount": 3, "teacherIds": ["T4"]},
                {"key": f"{section}:soft", "classIds": [section], "subjectName": "Soft Skills", "type": "theory", "periodCount": 3, "teacherIds": ["T5"]},
            ])
        blocks = []
        for block_code in ("OE2", "PE2"):
            blocks.append({"id": block_code, "code": block_code, "name": block_code, "periodsPerWeek": 4, "sections": [{"id": section} for section in "ABCD"], "courses": [{"code": f"{block_code}-1"}, {"code": f"{block_code}-2"}]})
            for section in "ABCD":
                for option in (1, 2):
                    for period in range(1, 5):
                        tasks.append({"key": f"{section}:{block_code}:{option}:{period}", "classIds": [section], "subjectCode": f"{block_code}-{option}", "subjectName": f"{block_code} option {option}", "type": "elective", "electiveBlockId": block_code, "periodCount": 1, "teacherIds": [f"{block_code}-T{option}"]})
        result = precheck({"classes": classes, "tasks": tasks, "electiveBlocks": blocks})
        totals = result["checks"][0]
        self.assertTrue(totals["ok"])
        for row in totals["items"]:
            self.assertEqual(row["periods"], 35, row["message"])
            self.assertEqual(sum(entry["periods"] for entry in row["countedRows"]), row["periods"])
            self.assertEqual(row["breakdown"], {"core": 15, "labs": 9, "softSkills": 3, "electives": 8})
            self.assertIn("has 35 = core 15 + labs 9 + soft skills 3 + electives 8", row["message"])

    def test_elective_block_room_bookings_count_toward_room_plan(self):
        classes=[{"id":str(i),"periodsPerDay":6,"lunchAfter":3,"days":[1,2,3,4,5,6]} for i in range(4)]
        classrooms=[{"id":f"r{i}","type":"classroom","active":True} for i in range(3)]
        tasks=[{"key":f"elective-{i}","type":"elective","electiveBlockId":"pe-2","outsideClassroom":True} for i in range(24)]
        check=evaluate_room_count({"classes":classes,"rooms":classrooms,"tasks":tasks,"roomCountRule":"n_minus_2"})
        self.assertTrue(check["ok"])
        self.assertEqual(check["suppliedElectiveRoomBlocks"],24)

    def test_elective_rooms_are_counted_once_per_course_and_aligned_slot(self):
        tasks=[
            {"key":f"{section}:{course}:p{period}","type":"elective","electiveBlockId":"pe-2",
             "electiveCourseCode":course,"alignmentKey":f"pe-2:p{period}"}
            for section in ("A","B","C") for course in ("PE-A","PE-B") for period in range(1,5)
        ]
        check=evaluate_room_count({"tasks":tasks})
        self.assertEqual(check["suppliedElectiveRoomBlocks"],8)


if __name__ == "__main__":
    unittest.main()
