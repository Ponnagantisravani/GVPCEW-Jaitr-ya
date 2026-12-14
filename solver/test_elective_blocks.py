import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from main import SolveRequest, solve
from checker import check_schedule


class ElectiveBlockSolverTests(unittest.TestCase):
    def test_shared_course_teachers_cover_all_sections_with_one_room_each(self):
        rooms=[{"id":f"room-{i}","name":f"Room {i}","type":"classroom","year":3,"active":True} for i in range(2)]
        classes=[{"id":section,"name":f"III {section}","year":3,"days":[1],"periodsPerDay":2,"lunchAfter":1,"allowedRoomIds":[room["id"] for room in rooms]} for section in ("A","B","C")]
        tasks=[]
        for course,teacher in (("PE-A","teacher-a"),("PE-B","teacher-b")):
            for period in range(1,3):
                tasks.append({"key":f"{course}-p{period}","classIds":["A","B","C"],"subjectCode":course,
                    "subjectName":course,"type":"elective","teacherIds":[teacher],"periodCount":1,
                    "alignmentKey":f"pe-block:p{period}","electiveBlockId":"pe-block",
                    "electiveCourseCode":course,"outsideClassroom":True,"roomIds":[room["id"] for room in rooms]})
        payload=SolveRequest(classes=classes,tasks=tasks,
            teachers=[{"id":"teacher-a","name":"Teacher A","availabilityMode":"preferred"},{"id":"teacher-b","name":"Teacher B","availabilityMode":"preferred"}],
            rooms=rooms,roomCountRule="none",timeLimitSeconds=3,diagnose=False)
        result=solve(payload)
        self.assertEqual(result["status"],"feasible",result.get("explanation"))
        self.assertEqual(len(result["events"]),4,result)
        by_slot={}
        for event in result["events"]:
            by_slot.setdefault(event["alignmentKey"],[]).append(event)
        self.assertEqual(len(by_slot),2)
        self.assertTrue(all(len(events)==2 for events in by_slot.values()))
        self.assertTrue(all(set(event["classIds"])=={"A","B","C"} for event in result["events"]))
        self.assertEqual(len({event["roomId"] for event in result["events"] if event["alignmentKey"]=="pe-block:p1"}),2)

    def test_block_options_align_and_use_separate_rooms_without_first_period(self):
        room_ids=[f"room-{i}" for i in range(4)]
        classes=[
            {"id":section,"name":f"III {section}","year":3,"days":[1],"periodsPerDay":3,"lunchAfter":1,"allowedRoomIds":room_ids}
            for section in ("A","B")
        ]
        tasks=[]
        teachers=[]
        for course_no,course_code in enumerate(("PE-A","PE-B")):
            for section_no,section in enumerate(("A","B")):
                teacher=f"teacher-{course_no}-{section_no}"
                teachers.append({"id":teacher,"name":teacher})
                tasks.append({"key":f"{course_code}-{section}","classIds":[section],"subjectName":course_code,
                    "subjectCode":course_code,"type":"elective","teacherIds":[teacher],"periodCount":1,
                    "alignmentKey":"pe-block:p1","electiveBlockId":"pe-block","electiveCourseCode":course_code,
                    "outsideClassroom":True,"disallowedPeriods":[1],"roomIds":room_ids})
        payload=SolveRequest(classes=classes,tasks=tasks,teachers=teachers,
            rooms=[{"id":rid,"name":rid,"type":"classroom","year":3,"active":True} for rid in room_ids],
            roomCountRule="none",timeLimitSeconds=3,diagnose=False)

        result=solve(payload)

        self.assertEqual(result["status"],"feasible",result.get("explanation"))
        self.assertEqual(len(result["events"]),4)
        self.assertEqual(len({(event["day"],event["period"]) for event in result["events"]}),1)
        self.assertNotEqual(result["events"][0]["period"],1)
        self.assertEqual(len({event["roomId"] for event in result["events"]}),4)
        self.assertTrue(all(event["electiveBlockId"]=="pe-block" for event in result["events"]))
        report=check_schedule(payload.model_dump(),result["events"],require_complete_grid=False)
        self.assertFalse(any(item["code"]=="no_teacher_clash" for item in report["hardViolations"]))


if __name__=="__main__":
    unittest.main()
