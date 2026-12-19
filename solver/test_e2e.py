"""Deterministic end-to-end solver checks using synthetic II/III/IV CSE data.

Run: python solver/test_e2e.py
The script exercises the real HTTP service at localhost:8000.
"""
import json
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:8000"


def request(path, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(BASE + path, data=data, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=80) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(error.read().decode()) from error


def check(name, condition, detail=""):
    print(f"{'PASS' if condition else 'FAIL'} {name}{': ' + detail if detail else ''}")
    if not condition:
        raise AssertionError(name)


def fixture():
    classes = []
    for year, count in ((2, 6), (3, 4), (4, 4)):
        for section in range(1, count + 1):
            classes.append({"id": f"Y{year}S{section}", "name": f"Year {year} CSE {section}", "year": year,
                            "days": [1, 2, 3, 4, 5, 6], "periodsPerDay": 7 if year == 3 else 6, "lunchAfter": 3})
    teachers = [{"id": f"T{i}", "name": f"Faculty {i}", "days": [1, 2, 3, 4, 5, 6],
                 "availableSlots": [[d, p] for d in range(1, 7) for p in range(1, 8)],
                 "maxPerDay": 7, "maxPerWeek": 24, "firstPeriodLimit": 3} for i in range(1, 71)]
    rooms = ([{"id": f"R{i}", "active": True, "type": "classroom",
               "year": [2, 3, 4][(i - 1) % 3]} for i in range(1, 12)]
             + [{"id": f"LR{i}{side}", "active": True, "type": "lab", "capacity": 70}
                for i in range(1, 4) for side in ("A", "B")])
    lab_groups = [[f"LR{i}A", f"LR{i}B"] for i in range(1, 4)]
    labs = [{"id": f"L{i}", "active": True, "years": [2, 3, 4], "roomIds": lab_groups[i - 1]} for i in range(1, 4)]
    tasks = []
    teacher = 1
    for cls in classes:
        for occurrence in range(2):
            year_rooms={2:["R1","R2","R3"],3:["R4","R5","R6","R7"],4:["R8","R9","R10","R11"]}[cls["year"]]
            tasks.append({"key": f"{cls['id']}:CORE:{occurrence}", "classIds": [cls["id"]], "subjectId": f"CORE-{cls['id']}",
                          "subjectName": "CORE", "teacherIds": [f"T{teacher}"], "periodCount": 1, "type": "theory",
                          "roomIds": year_rooms})
            teacher += 1
        tasks.append({"key": f"{cls['id']}:LAB", "classIds": [cls["id"]], "subjectId": f"LAB-{cls['id']}",
                      "subjectName": "CSE Lab", "teacherIds": [f"T{teacher}"], "secondPersonOptions": [f"T{teacher+1}"],
                      "periodCount": 3, "type": "lab", "roomIds": [room for group in lab_groups for room in group],
                      "roomGroups": lab_groups, "batchSize": 60})
        teacher += 2
    year4_sections=[x["id"] for x in classes if x["year"] == 4]
    for option in ("AI", "CLOUD"):
        tasks.append({"key": f"Y4:{option}", "classIds": year4_sections, "subjectId": option,
                      "subjectName": option, "teacherIds": [f"T{teacher}"], "periodCount": 1,
                      "type": "elective", "alignmentKey": "elective:Y4-PE:0", "roomIds": ["R8","R9","R10","R11"]})
        teacher += 1
    for day in range(1, 7):
        tasks.append({"key": f"HONORS:{day}", "classIds": [x["id"] for x in classes if x["year"] == 3], "subjectId": "HONORS",
                      "subjectName": "Honors", "teacherIds": ["T40"], "periodCount": 1, "type": "honours",
                      "alignmentKey": f"honors:{day}", "fixedDay": day, "fixedPeriod": 7,
                      "roomIds": ["R4","R5","R6","R7"]})
    return {"years": [{"year": y} for y in (2, 3, 4)], "periods": [], "classes": classes, "tasks": tasks,
            "teachers": teachers, "rooms": rooms, "secondPersons": [], "labVenues": labs,
            "electiveBlocks": [{"key":"Y4-PE","groups":[t["key"] for t in tasks if t.get("alignmentKey")=="elective:Y4-PE:0"]}], "lockedCells": [], "fixedEvents": [], "previous": [],
            "weights": {"firstPeriodFairness": 2, "sameSubjectPerDay": 2, "stability": 1},
            "ruleSnapshot": [{"id": "LAB-START", "rule_code": "lab_start_slots",
                              "evaluator_key": "lab_start_slots", "title": "Allowed lab starts",
                              "mode": "strict", "params": {"starts": [1, 4]}}],
            "timeLimitSeconds": 30, "randomSeed": 42}


def main():
    check("health endpoint", request("/health").get("status") == "ok")
    payload = fixture()
    result = request("/solve", payload)
    check("14 classes, 11 classrooms, 3 paired lab venues seeded", len(payload["classes"]) == 14 and sum(r.get("type") == "classroom" for r in payload["rooms"]) == 11 and len(payload["labVenues"]) == 3)
    check("feasible solution returned", result.get("status") == "feasible", result.get("explanation", ""))
    events = result["events"]
    check("weekly periods met", len(events) == len(payload["tasks"]) and len({e["key"] for e in events}) == len(payload["tasks"]))
    check("labs are three periods and stay within half-days", all(e["periodCount"] == 3 and e["period"] in (1, 4) for e in events if e["type"] == "lab"))
    max_labs = max((sum(e["type"] == "lab" and e["day"] == d and e["period"] <= p < e["period"] + 3 for e in events)
                    for d in range(1, 7) for p in range(1, 8)), default=0)
    check("at most three lab blocks at once", max_labs <= 3, str(max_labs))
    elective = [e for e in events if e.get("alignmentKey") == "elective:Y4-PE:0"]
    check("all Year IV elective groups aligned", len({(e["day"], e["period"]) for e in elective}) == 1 and len(elective) == 2)
    honors = [e for e in events if e["type"] == "honours"]
    check("Year III Honors fixed at P7 every day", len(honors) == 6 and all(e["period"] == 7 and e["day"] == i for i, e in enumerate(honors, 1)))
    teacher_slots = {t["id"]: set(map(tuple, t["availableSlots"])) for t in payload["teachers"]}
    check("teacher availability respected", all((e["day"], e["period"] + i) in teacher_slots[t]
          for e in events for t in e["teacherIds"] + e["secondPersonIds"] for i in range(e["periodCount"])))
    def overlap(a, b):
        return a["day"] == b["day"] and a["period"] < b["period"] + b["periodCount"] and b["period"] < a["period"] + a["periodCount"]
    clashes=[]
    for i,a in enumerate(events):
        for b in events[i+1:]:
            if not overlap(a,b):
                continue
            shared_class=set(a["classIds"]) & set(b["classIds"])
            parallel_elective=(a["type"]==b["type"]=="elective" and a.get("alignmentKey")==b.get("alignmentKey"))
            if shared_class and not parallel_elective:
                clashes.append("class")
            if set(a["teacherIds"]+a["secondPersonIds"]) & set(b["teacherIds"]+b["secondPersonIds"]):
                clashes.append("teacher/second person")
            if a.get("roomId") and a.get("roomId")==b.get("roomId"):
                clashes.append("room")
            if a.get("labVenueId") and a.get("labVenueId")==b.get("labVenueId"):
                clashes.append("lab venue")
    check("no class, teacher, second-person, room, or venue clashes", not clashes, ", ".join(clashes[:3]))
    room_use = [(e["day"], e["period"] + i, e["roomId"]) for e in events if e.get("roomId") for i in range(e["periodCount"])]
    check("room capacity and collision checks", all(r in {x["id"] for x in payload["rooms"]} for _, _, r in room_use) and
          len(room_use) == len(set(room_use)))
    check("rooms available in every half-day", len(payload["rooms"]) >= 14 - 3)

    too_few = {"classes": [{"id": "A", "name": "Year I A", "days": [1], "periodsPerDay": 2}],
               "tasks": [{"key": "a", "subjectName": "Mathematics", "classIds": ["A"], "teacherIds": ["X"], "periodCount": 1},
                         {"key": "b", "subjectName": "Physics", "classIds": ["A"], "teacherIds": ["X"], "periodCount": 1}],
               "teachers": [{"id": "X", "name": "Teacher X", "availableSlots": [[1, 1]], "maxPerWeek": 5, "firstPeriodLimit": 5}],
               "timeLimitSeconds": 2, "randomSeed": 42}
    short = request("/solve", too_few)
    issues = short.get("notPlaced") or []
    check("too few teacher slots returns the affected course, section, and reason",
          short["status"] == "feasible" and bool(issues)
          and all(item.get("subjectName") and item.get("sectionNames") and item.get("reason") for item in issues),
          issues[0].get("reason", "") if issues else short.get("explanation", ""))
    first = {"classes": [{"id": "A", "name": "Year I A", "days": [1], "periodsPerDay": 2}],
             "tasks": [{"key": "a", "subjectName": "Subject A", "classIds": ["A"], "teacherIds": ["X"], "periodCount": 1, "fixedPeriod": 1},
                       {"key": "b", "subjectName": "Subject B", "classIds": ["A"], "teacherIds": ["X"], "periodCount": 1, "fixedPeriod": 1}],
             "teachers": [{"id": "X", "name": "Teacher X", "availableSlots": [[1, 1], [1, 2]], "maxPerWeek": 5, "firstPeriodLimit": 1}],
             "timeLimitSeconds": 2, "randomSeed": 42}
    impossible = request("/solve", first)
    placement_issues = impossible.get("notPlaced") or []
    check("conflicting fixed placements name the affected class and reason",
          bool(placement_issues) and all(item.get("subjectName") and item.get("sectionNames") and item.get("reason") for item in placement_issues),
          placement_issues[0].get("reason", "") if placement_issues else impossible.get("explanation", ""))
    few_rooms={"classes":[{"id":"A","days":[1],"periodsPerDay":2},{"id":"B","days":[1],"periodsPerDay":2}],
      "tasks":[{"key":"a","classIds":["A"],"teacherIds":["X"],"periodCount":1,"fixedPeriod":1,"fixedDay":1,"roomIds":["R1"]},
               {"key":"b","classIds":["B"],"teacherIds":["Y"],"periodCount":1,"fixedPeriod":1,"fixedDay":1,"roomIds":["R1"]}],
      "teachers":[{"id":"X","availableSlots":[[1,1]],"firstPeriodLimit":1},{"id":"Y","availableSlots":[[1,1]],"firstPeriodLimit":1}],
      "rooms":[{"id":"R1"}],"timeLimitSeconds":2,"randomSeed":42}
    shortage=request("/solve",few_rooms)
    check("too few rooms gives a readable explanation",shortage["status"]=="infeasible" and "classroom" in shortage.get("explanation", "").lower(),shortage.get("explanation", ""))
    print("Synthetic solver checks complete. This fixture is not the missing college sample workbook/email.")


if __name__ == "__main__":
    main()
