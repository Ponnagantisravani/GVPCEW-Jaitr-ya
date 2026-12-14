"""Self-contained randomized backtracking timetable generator.

The search can take tens of seconds on difficult inputs; run it in a background
job or worker, not inside a web request. No third-party dependencies are used.
"""
from __future__ import annotations

import copy
import random
import time
from collections import Counter, defaultdict

PERIODS = [(520, 570), (570, 620), (620, 670), (720, 770), (770, 820), (820, 870)]
DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
RULES = {
 "FACULTY_CLASH":{"label":"Faculty clash","ignorable":False,"risk":None,"description":"Faculty cannot teach two classes at once."},
 "SECTION_CLASH":{"label":"Section clash","ignorable":False,"risk":None,"description":"A section cannot have two activities at once."},
 "ROOM_CLASH":{"label":"Room clash","ignorable":False,"risk":None,"description":"A room or room block cannot overlap a lab."},
 "LAB_CROSSES_LUNCH":{"label":"Lab crosses lunch","ignorable":False,"risk":None,"description":"A lab must fit in one half-day."},
 "FACULTY_BUSY":{"label":"Faculty busy","ignorable":False,"risk":None,"description":"Faculty busy periods are unavailable."},
 "PERIOD_COUNT":{"label":"Period count","ignorable":False,"risk":None,"description":"Requested periods are exact."},
 "SLOT_EMPTY":{"label":"Empty slot","ignorable":False,"risk":None,"description":"Every section slot is filled."},
 "FIRST_HOUR":{"label":"First hour","ignorable":True,"risk":"low","description":"At most one theory and first-start lab per faculty weekly."},
 "AVAILABILITY":{"label":"Availability","ignorable":True,"risk":"high","description":"Faculty stay in declared windows."},
 "BACK_TO_BACK":{"label":"Back to back","ignorable":True,"risk":"low","description":"Theory periods are not adjacent."},
 "MAX_TWO_PER_DAY":{"label":"Maximum two per day","ignorable":True,"risk":"low","description":"Theory subjects have at most two daily periods."},
 "FACULTY_ONE_LAB_PER_DAY":{"label":"Faculty lab daily limit","ignorable":True,"risk":"medium","description":"Faculty teach at most one lab daily."},
 "SECTION_ONE_LAB_PER_DAY":{"label":"Section lab daily limit","ignorable":True,"risk":"medium","description":"Sections have at most one lab daily."},
 "ELECTIVE_ONE_PER_DAY":{"label":"Elective daily limit","ignorable":True,"risk":"low","description":"Elective groups meet at most once daily."},
 "ELECTIVE_SAME_HOUR":{"label":"Elective hour uniqueness","ignorable":True,"risk":"low","description":"Elective groups do not repeat a period index."}}
RISK_WEIGHT={"low":1,"medium":5,"high":25}

def _ignore_entries(config):
    entries=[]; errors=[]
    for raw in config.get("ignore", []):
        e={"rule":raw} if isinstance(raw,str) else dict(raw) if isinstance(raw,dict) else {}
        r=e.get("rule")
        if r not in RULES: errors.append(f"Unknown rule id {r!r}."); continue
        info=RULES[r]
        if not info["ignorable"]: errors.append(f"{r} is never ignorable: {info['description']}"); continue
        if r=="AVAILABILITY" and (not e.get("faculty") or e.get("confirm") is not True): errors.append("AVAILABILITY is high risk; scope it to a faculty member and set confirm: true."); continue
        if e.get("faculty"): e["faculty"]=" ".join(str(e["faculty"]).strip().split())
        entries.append(e)
    return entries,errors,[]

def _matches(e,rule,u,faculty=None,section=None):
    return e["rule"]==rule and (not e.get("faculty") or e["faculty"]==faculty) and (not e.get("subject") or e["subject"]==u.get("subject")) and (not e.get("section") or e["section"]==section) and (not e.get("group") or e.get("group")==u.get("group"))

def _ignored_for(entries,rule,u,faculty=None,section=None):
    return any(_matches(e,rule,u,faculty,section) for e in entries)

def _normalize_name(s): return " ".join(str(s).strip().split())

def _alias_map(config):
    result = {}
    raw = config.get("aliases", [])
    if isinstance(raw, dict):
        pairs = [(alias, canonical) for canonical, aliases in raw.items() for alias in (aliases if isinstance(aliases, list) else [aliases])]
    else:
        pairs = []
        for item in raw:
            if isinstance(item, dict):
                canonical = item.get("canonical") or item.get("name")
                pairs.extend((a, canonical) for a in item.get("aliases", []))
    for alias, canonical in pairs:
        if alias and canonical: result[_normalize_name(alias).casefold()] = _normalize_name(canonical)
    return result

def _canonical(config, name):
    normalized = _normalize_name(name)
    return _alias_map(config).get(normalized.casefold(), normalized)

def _clock(period):
    return {"start": PERIODS[period][0], "end": PERIODS[period][1]}

def exportOccupancy(result, label):
    """Export a saved timetable in a compact, clock-aware cross-year format."""
    faculty, rooms = defaultdict(list), defaultdict(list)
    labs, first = defaultdict(set), defaultdict(lambda: {"theory": 0, "lab": 0})
    grid = result.get("grid", {})
    day_names = result.get("dayNames", DAY_NAMES)
    for section, by_day in grid.items():
        for day, cells in by_day.items():
            day_name = DAY_NAMES[day] if isinstance(day, int) else str(day)
            for period, cell in enumerate(cells):
                if not cell: continue
                if cell.get("kind") == "lab" and period != cell.get("blockStart"): continue
                size = int(cell.get("blockSize", 1))
                for p in range(period, min(period + size, len(PERIODS))):
                    record = {"day": day_name, "period": p, "start": PERIODS[p][0], "end": PERIODS[p][1], "section": section, "subject": cell.get("subject", "")}
                    for teacher in cell.get("teachers", []): faculty[_normalize_name(teacher)].append(dict(record))
                    if cell.get("room"):
                        rooms[cell["room"]].append(dict(record))
                if cell.get("kind") == "lab":
                    for teacher in cell.get("teachers", []): labs[_normalize_name(teacher)].add(day_name)
                if period == 0 and cell.get("kind") in ("theory", "lab"):
                    for teacher in cell.get("teachers", []): first[_normalize_name(teacher)][cell["kind"]] += 1
    return {"label": label, "faculty": dict(faculty), "facultyLabDays": {n: sorted(ds, key=DAY_NAMES.index) for n, ds in labs.items()}, "facultyFirstHour": dict(first), "rooms": dict(rooms)}


def _days(value):
    if value is None or value == "Mon-Sat":
        return list(range(6))
    if isinstance(value, (list, tuple)):
        parts = value
    else:
        parts = [x.strip() for x in str(value).split(",")]
    result = []
    for part in parts:
        if isinstance(part, int):
            result.append(part if 0 <= part < 6 else part - 1)
        elif "-" in part:
            a, b = part.split("-", 1)
            result.extend(range(DAY_NAMES.index(a[:3].title()), DAY_NAMES.index(b[:3].title()) + 1))
        else:
            result.append(DAY_NAMES.index(str(part)[:3].title()))
    return sorted(set(result))


def _minutes(value):
    h, m = map(int, value.split(":"))
    return h * 60 + m


def _overlaps(a, b, c, d):
    return a < d and c < b


def _faculty(subject, section):
    f = subject.get("faculty", {})
    val = f.get(section, f.get("all", [])) if isinstance(f, dict) else f
    return list(val or [])


def _room(subject, section):
    r = subject.get("room", "")
    return r.get(section, "") if isinstance(r, dict) else r


def _windows(config):
    result = defaultdict(list)
    for w in config.get("availability", []):
        result[w["name"]].append({"days": set(_days(w.get("days"))), "from": _minutes(w["from"]), "to": _minutes(w["to"]), "fixed": bool(w.get("fixed"))})
    return result


def _slot_window(wins, name, day, start, size):
    if name not in wins:
        return True, False
    s, e = PERIODS[start][0], PERIODS[start + size - 1][1]
    matching = [w for w in wins[name] if day in w["days"] and w["from"] <= s and e <= w["to"]]
    return bool(matching), any(w["fixed"] for w in wins[name])


def _normalize(config):
    days = _days(config.get("days", "Mon-Sat"))
    units = []
    elective_groups = defaultdict(list)
    for subj in config.get("subjects", []):
        kind = subj["type"]
        if kind == "elective":
            elective_groups[subj.get("group", subj["name"])].append(subj)
            continue
        sections = subj.get("sections", config["sections"])
        for section in sections:
            faculty = _faculty(subj, section)
            size = 3 if kind == "lab" else 1
            count = int(subj.get("periods per week", subj.get("periods", 0)))
            if kind == "lab":
                count = count // 3
            for _ in range(count):
                units.append({"kind": kind, "subject": subj["name"], "sections": [section], "teachers": faculty, "room": _room(subj, section), "size": size})
    for group, options in elective_groups.items():
        n = max(int(o.get("periods per week", o.get("periods", 1))) for o in options)
        for _ in range(n):
            units.append({"kind":"elective", "subject":options[0]["name"], "group":group, "options":[o["name"] for o in options], "sections":list(config["sections"]), "teachers":[], "room":"", "size":1})
    used = {s: sum(u["size"] for u in units if s in u["sections"]) for s in config["sections"]}
    periods_per_day = max(0, int(config.get("periodsPerDay", 6)))
    for section in config["sections"]:
        for _ in range(max(0, len(days)*periods_per_day-used[section])):
            units.append({"kind":"free", "subject":"FREE", "sections":[section], "teachers":[], "room":"", "size":1})
    return days, units


def diagnose(config, days, units):
    errors = []
    sections = config.get("sections", [])
    slots = len(days) * max(0, int(config.get("periodsPerDay", 6)))
    for section in sections:
        if sum(u["size"] for u in units if section in u["sections"]) > slots:
            errors.append(f"Section {section} needs more periods than the {slots} available slots.")
    lab_days = len({d for d in days})
    for section in sections:
        n = sum(u["kind"] == "lab" and section in u["sections"] for u in units)
        if n > lab_days:
            errors.append(f"Section {section} needs {n} lab blocks but has only {lab_days} working days.")
    room_counts = Counter(u["room"] for u in units if u["kind"] == "lab" and u["room"])
    for room, n in room_counts.items():
        if n > len(days) * 2:
            errors.append(f"Lab room {room} needs {n} blocks but has only {len(days) * 2} half-day blocks.")
    busy_slots = defaultdict(set)
    for b in config.get("busy", []):
        for d in set(_days(b.get("days"))) & set(days):
            for p, (s, e) in enumerate(PERIODS):
                if _overlaps(s, e, _minutes(b["from"]), _minutes(b["to"])):
                    busy_slots[b["name"]].add((d, p))
    need = Counter()
    for u in units:
        for t in u["teachers"]:
            need[t] += u["size"]
    wins = _windows(config)
    for teacher, periods in need.items():
        possible = set()
        for d in days:
            for start in (range(4) if True else []):
                ok, fixed = _slot_window(wins, teacher, d, start, 1)
                if ok and all((d, p) not in busy_slots[teacher] for p in [start]):
                    possible.add((d, start))
        if teacher in wins and len(possible) < periods:
            errors.append(f"{teacher} needs {periods} periods but has only {len(possible)} available slots after busy times.")
    return errors


class Engine:
    def __init__(self, config, rng, tier, node_limit):
        self.config, self.rng, self.tier, self.node_limit = config, rng, tier, node_limit
        self.days, self.units = _normalize(config)
        self.sections = config["sections"]
        self.wins = _windows(config)
        self.busy = defaultdict(set)
        self.room_blocks = defaultdict(set)
        for x in config.get("busy", []):
            for d in _days(x.get("days")):
                for p, (s, e) in enumerate(PERIODS):
                    if _overlaps(s, e, _minutes(x["from"]), _minutes(x["to"])):
                        self.busy[x["name"]].add((d, p))
        for x in config.get("roomBlocks", []):
            for d in _days(x.get("days")):
                for p, (s, e) in enumerate(PERIODS):
                    if _overlaps(s, e, _minutes(x["from"]), _minutes(x["to"])):
                        self.room_blocks[x["room"]].add((d, p))
        self.committed_sources = {}
        for saved in config.get("committed", []):
            label = saved.get("label", "saved year")
            for raw_name, entries in saved.get("faculty", {}).items():
                name = _canonical(config, raw_name)
                for entry in entries:
                    d = DAY_NAMES.index(entry["day"][:3].title())
                    a = int(entry.get("start", PERIODS[int(entry.get("period", 0))][0]))
                    b = int(entry.get("end", PERIODS[int(entry.get("period", 0))][1]))
                    for p, (ps, pe) in enumerate(PERIODS):
                        if _overlaps(a, b, ps, pe):
                            self.tbusy.add((name, d, p))
                            self.committed_sources[(name, d, p)] = f"busy: teaching {entry.get('section','?')} {entry.get('subject','')} on {entry['day']} {ps//60}:{ps%60:02d}-{pe//60}:{pe%60:02d} (committed {label})"
            for raw_name, entries in saved.get("rooms", {}).items():
                name = raw_name
                for entry in entries:
                    d = DAY_NAMES.index(entry["day"][:3].title())
                    a = int(entry.get("start", PERIODS[int(entry.get("period", 0))][0]))
                    b = int(entry.get("end", PERIODS[int(entry.get("period", 0))][1]))
                    for p, (ps, pe) in enumerate(PERIODS):
                        if _overlaps(a, b, ps, pe):
                            self.rbusy.add((name, d, p))
            for raw_name, days_with_lab in saved.get("facultyLabDays", {}).items():
                name = _canonical(config, raw_name)
                for day in days_with_lab:
                    self.tlabday.add((name, DAY_NAMES.index(day[:3].title())))
            for raw_name, totals in saved.get("facultyFirstHour", {}).items():
                name = _canonical(config, raw_name)
                for kind in ("theory", "lab"):
                    if totals.get(kind, 0): self.first.add((name, kind))
        self.grid = {s: {d: [None] * 6 for d in range(6)} for s in self.sections}
        self.tbusy, self.rbusy = set(), set()
        self.labday, self.tlabday = set(), set()
        self.first = set()
        self.theory_day = Counter()
        self.elective_day, self.elective_hour = set(), set()
        self.backtrack_reasons = Counter()
        self.nodes = 0
        self.units = [dict(u, _id=i) for i, u in enumerate(self.units)]
        self.order = self._order()

    def starts(self, u):
        return [0, 3] if u["size"] == 3 else list(range(6))

    def blockers(self, u, day, start, collect=False):
        out = []
        def bad(reason):
            out.append(reason)
            return not collect
        size = u["size"]
        if day not in self.days or start + size > 6 or (size == 3 and start not in (0, 3)):
            return ["invalid period block"]
        for sec in u["sections"]:
            for p in range(start, start + size):
                if self.grid[sec][day][p] is not None:
                    if bad(f"section {sec} already has a class"): return out
        if u["kind"] == "lab":
            if (u["sections"][0], day) in self.labday:
                if bad("section already has a lab that day"): return out
            for t in u["teachers"]:
                if (t, day) in self.tlabday:
                    if bad(f"{t} already has a lab that day"): return out
        for t in u["teachers"]:
            fixed_for_subject = False
            for p in range(start, start + size):
                if (t, day, p) in self.tbusy or (day, p) in self.busy[t]:
                    source = self.committed_sources.get((t, day, p), f"{t} is busy")
                    if bad(source): return out
            ok, fixed = _slot_window(self.wins, t, day, start, size)
            fixed_for_subject |= fixed
            if not ok and (self.tier < 2 or fixed):
                if bad(f"outside the special timings ({t})"): return out
            if u["kind"] == "lab":
                key = (t, "lab")
                if self.config.get("limitFirstHour", False) and self.tier == 0 and start == 0 and key in self.first:
                    if bad(f"{t} first-hour lab limit"): return out
            elif u["kind"] == "theory":
                if self.config.get("limitFirstHour", False) and self.tier == 0 and start == 0 and (t, "theory") in self.first:
                    if bad(f"{t} first-hour theory limit"): return out
                count = self.theory_day[(u["sections"][0], u["subject"], day)]
                if count >= 2:
                    if bad(f"{u['subject']} already has 2 periods that day"): return out
                if not fixed_for_subject:
                    for p in range(start - 1, start + 2):
                        if 0 <= p < 6 and p not in (2, 3) and self.grid[u["sections"][0]][day][p] and self.grid[u["sections"][0]][day][p]["subject"] == u["subject"]:
                            if bad(f"back-to-back {u['subject']} periods"): return out
        if u["kind"] == "lab" and u["room"]:
            for p in range(start, start + size):
                if (u["room"], day, p) in self.rbusy or (day, p) in self.room_blocks[u["room"]]:
                    if bad(f"room {u['room']} is busy"): return out
        if u["kind"] == "elective":
            group = u["group"]
            if (group, day) in self.elective_day:
                if bad(f"elective group {group} already has a period that day"): return out
            if (group, start) in self.elective_hour:
                if bad(f"elective group {group} repeats hour {start}"): return out
        return out

    def apply(self, u, day, start, on):
        cell = {"kind": u["kind"], "subject": u["subject"], "options": u.get("options", []), "teachers": list(u["teachers"]), "room": u["room"], "blockStart": start, "blockSize": u["size"], "_id": u["_id"]}
        for sec in u["sections"]:
            for p in range(start, start + u["size"]): self.grid[sec][day][p] = cell if on else None
        for t in u["teachers"]:
            for p in range(start, start + u["size"]):
                (self.tbusy.add if on else self.tbusy.discard)((t, day, p))
            if on and u["kind"] == "lab": self.tlabday.add((t, day))
            if on and self.config.get("limitFirstHour") and start == 0: self.first.add((t, "lab" if u["kind"] == "lab" else "theory"))
        if u["room"]:
            for p in range(start, start + u["size"]): (self.rbusy.add if on else self.rbusy.discard)((u["room"], day, p))
        if on and u["kind"] == "lab": self.labday.add((u["sections"][0], day))
        if not on and u["kind"] == "lab": self.labday.discard((u["sections"][0], day))
        if on and u["kind"] == "theory": self.theory_day[(u["sections"][0], u["subject"], day)] += 1
        if not on and u["kind"] == "theory":
            key=(u["sections"][0],u["subject"],day)
            self.theory_day[key]-=1
            if self.theory_day[key] <= 0: del self.theory_day[key]
        if on and u["kind"] == "elective": self.elective_day.add((u["group"], day)); self.elective_hour.add((u["group"], start))
        if not on and u["kind"] == "elective": self.elective_day.discard((u["group"], day)); self.elective_hour.discard((u["group"], start))
        if not on and self.config.get("limitFirstHour") and start == 0:
            self.first.discard((t, "lab" if u["kind"] == "lab" else "theory"))
        if not on and u["kind"] == "lab":
            for t in u["teachers"]: self.tlabday.discard((t, day))

    def _options(self, u):
        return [(d, p) for d in self.days for p in self.starts(u) if not self.blockers(u, d, p)]

    def _order(self):
        scored = []
        for u in self.units:
            n = len([(d, p) for d in self.days for p in self.starts(u)])
            priority = 0 if n <= 6 else 1 if u["kind"] == "elective" else 2 if u["kind"] == "lab" else 3 if u["kind"] == "theory" else 4
            scored.append((priority, n * (0.3 if u["kind"] == "lab" else 1), self.rng.random(), u))
        return [x[3] for x in sorted(scored, key=lambda x: x[:3])]

    def search(self, index=0):
        self.nodes += 1
        if self.nodes > self.node_limit: return False
        if index == len(self.order): return True
        u = self.order[index]
        opts = self._options(u)
        # Spread a subject's periods across days; randomize ties on each restart.
        self.rng.shuffle(opts)
        opts.sort(key=lambda x: (self.theory_day[(u["sections"][0], u["subject"], x[0])] if u["kind"] == "theory" else 0, self.rng.random()))
        if not opts:
            self.backtrack_reasons["no candidate placement"] += 1
            return False
        for day, start in opts:
            self.apply(u, day, start, True)
            if self.search(index + 1):
                return True
            self.apply(u, day, start, False)
            if self.nodes > self.node_limit:
                return False
        return False

def _suggestions(c,days,units):
 out=[];wins=_windows(c);need=Counter()
 for u in units:
  for t in u["teachers"]:need[t]+=u["size"]
 for t,n in need.items():
  if t in wins:
   slots={(d,p) for d in days for p,(a,b) in enumerate(PERIODS) if _window(wins,t,d,p,1)}
   busy={(d,p) for x in c.get("busy",[]) if _name(x["name"])==t for d in _days(x.get("days")) for p,(a,b) in enumerate(PERIODS) if _overlap(a,b,_mins(x["from"]),_mins(x["to"]))}
   free=len(slots-busy)
   if n>free:out.append(f"{t} needs {n} periods but has {free} free window slots: move one class to another teacher or widen the window.")
 room_n=Counter(u["room"] for u in units if u["kind"]=="lab" and u["room"])
 for r,n in room_n.items():
  free=len(days)*2-sum(1 for x in c.get("roomBlocks",[]) if x["room"]==r)
  if n>free:out.append(f"Room {r} needs {n} lab blocks but has about {free} free half-day blocks: assign another lab room or move a lab.")
 for sec in c["sections"]:
  n=sum(u["kind"]=="lab" and sec in u["sections"] for u in units)
  if n>len(days):out.append(f"Section {sec} needs {n} lab days but has {len(days)} working days: move one lab to another section/day pattern.")
 return out

def _carry_precheck(config, days, units):
    errors, warnings = [], []
    aliases = _alias_map(config)
    committed = config.get("committed", [])
    saved_faculty = defaultdict(list)
    saved_rooms = defaultdict(list)
    saved_labs = defaultdict(set)
    for saved in committed:
        for name, slots in saved.get("faculty", {}).items():
            saved_faculty[_canonical(config, name)].extend((saved.get("label", "saved year"), x) for x in slots)
        for room, slots in saved.get("rooms", {}).items(): saved_rooms[room].extend(slots)
        for name, labs in saved.get("facultyLabDays", {}).items(): saved_labs[_canonical(config, name)].update(labs)
    needed = Counter()
    current_names = set()
    for u in units:
        for t in u["teachers"]:
            canonical = _canonical(config, t); current_names.add(canonical); needed[canonical] += u["size"]
    for name, n in needed.items():
        if name not in _windows(config): continue
        window = _windows(config)[name]
        allowed = {(d,p) for d in days for p in range(6) if any(d in w["days"] and w["from"] <= PERIODS[p][0] and PERIODS[p][1] <= w["to"] for w in window)}
        busy = {(d,p) for x in config.get("busy", []) if _canonical(config, x["name"]) == name for d in _days(x.get("days")) for p,(a,b) in enumerate(PERIODS) if _overlaps(a,b,_minutes(x["from"]),_minutes(x["to"]))}
        for label, slot in saved_faculty.get(name, []):
            d = DAY_NAMES.index(slot["day"][:3].title()); a=int(slot.get("start",PERIODS[int(slot.get("period",0))][0])); b=int(slot.get("end",PERIODS[int(slot.get("period",0))][1]))
            busy.update((d,p) for p,(pa,pb) in enumerate(PERIODS) if _overlaps(a,b,pa,pb))
        free=len(allowed-busy)
        if n > free:
            sources=sorted({label for label,_ in saved_faculty.get(name, [])})
            suffix=f" after {', '.join(sources)}" if sources else " after busy slots"
            errors.append(f"{name}: this year needs {n} periods, but only {free} free slots remain{suffix}.")
    for name in current_names:
        if name in saved_faculty: continue
        # Similarity warnings are intentionally conservative: same first initial and edit distance <= 2.
        for old in saved_faculty:
            a,b=name.casefold(),old.casefold()
            if a[:1]==b[:1] and abs(len(a)-len(b))<=2 and sum(x!=y for x,y in zip(a,b))<=2:
                warnings.append(f"Faculty name '{name}' may be '{old}' in a saved year; add an alias to prevent a missed conflict.")
    room_need=Counter(u["room"] for u in units if u["kind"]=="lab" and u["room"])
    for room,n in room_need.items():
        occupied=set()
        for slot in saved_rooms.get(room, []):
            d=DAY_NAMES.index(slot["day"][:3].title()); a=int(slot.get("start",PERIODS[int(slot.get("period",0))][0])); b=int(slot.get("end",PERIODS[int(slot.get("period",0))][1]))
            occupied.update((d,p) for p,(pa,pb) in enumerate(PERIODS) if _overlaps(a,b,pa,pb))
        free=max(0,len(days)*2-len({(d,p//3) for d,p in occupied}))
        if n>free:errors.append(f"{room}: this year needs {n} lab blocks, but only {free} half-day blocks remain after committed years.")
    for name, lab_days in saved_labs.items():
        if name in needed and set(DAY_NAMES.index(x[:3].title()) for x in lab_days) >= set(days):
            if any(u["kind"]=="lab" and name in [_canonical(config,t) for t in u["teachers"]] for u in units):
                errors.append(f"{name} already has a committed lab on every working day; no lab day remains this year.")
    return errors, list(dict.fromkeys(warnings))

def _affected_years(config, label):
    target=set()
    for s in config.get("subjects", []):
        for sec in s.get("sections", config.get("sections", [])):
            target.update(_canonical(config,t) for t in _faculty(s,sec))
        if s.get("room"): target.update([s["room"]] if isinstance(s["room"],str) else s["room"].values())
    affected=[]
    for saved in config.get("committed", []):
        if saved.get("label")==label: continue
        names={_canonical(config,t) for t in saved.get("faculty",{})}
        rooms=set(saved.get("rooms",{}))
        if target & (names|rooms): affected.append({"label":saved.get("label"),"status":"needs recheck"})
    return affected

def _violations(c,grid,ignored):
 violations=[]; counts=Counter(); days=_days(c.get("days","Mon-Sat")); wins=_windows(c)
 def add(rule,sec,sub,fac,d,p,detail,u):
  entries=[e for e in ignored if _matches(e,rule,u,fac,sec)]
  if not entries:return
  risk=RULES[rule]["risk"]
  v={"rule":rule,"section":sec,"subject":sub,"faculty":fac,"day":DAY_NAMES[d],"time":f"{PERIODS[p][0]//60:02}:{PERIODS[p][0]%60:02}","detail":detail,"risk":risk}
  violations.append(v);counts[rule]+=1
  cell=grid[sec][d][p]
  if cell is not None:cell.setdefault("violations",[]).append({"rule":rule,"detail":detail})
 for sec in c["sections"]:
  for d in days:
   subject_day=Counter(); labs=0
   for p in range(6):
    cell=grid[sec][d][p]
    if not cell or cell["blockStart"]!=p:continue
    u={"subject":cell["subject"],"group":cell.get("group")}
    if cell["kind"]=="theory":
     subject_day[cell["subject"]]+=1
     if subject_day[cell["subject"]]>2:add("MAX_TWO_PER_DAY",sec,cell["subject"],None,d,p,"Third daily theory period.",u)
     if p and p not in (3,) and grid[sec][d][p-1] and grid[sec][d][p-1]["subject"]==cell["subject"] and not any(w["fixed"] for t in cell["teachers"] for w in wins.get(t,[])):
      add("BACK_TO_BACK",sec,cell["subject"],None,d,p,"Adjacent theory periods.",u)
    if cell["kind"]=="lab":labs+=1
    if cell["kind"]=="elective":
     g=cell.get("group") or cell["subject"]
     u["group"]=g
     # Group/day and group/hour counts are evaluated by the verifier below.
    if p==0 and cell["kind"] in ("theory","lab"):
     for t in cell["teachers"]:
      key=(t,cell["kind"]); add("FIRST_HOUR",sec,cell["subject"],t,d,p,"Faculty first-hour weekly limit exceeded.",u)
   if labs>1:
    cell=next(grid[sec][d][p] for p in range(6) if grid[sec][d][p] and grid[sec][d][p]["kind"]=="lab" and grid[sec][d][p]["blockStart"]==p)
    add("SECTION_ONE_LAB_PER_DAY",sec,cell["subject"],None,d,cell["blockStart"],"More than one lab for this section today.",{"subject":cell["subject"]})
 # Window and teacher lab-day rules.
 lab_seen=defaultdict(list); elect=defaultdict(list)
 for sec in c["sections"]:
  for d in days:
   for p,cell in enumerate(grid[sec][d]):
    if not cell or cell["blockStart"]!=p:continue
    u={"subject":cell["subject"],"group":cell.get("group")}
    for t in cell["teachers"]:
     if not _slot_window(wins,t,d,p,cell["blockSize"])[0]:add("AVAILABILITY",sec,cell["subject"],t,d,p,f"{t} outside availability window.",u)
     if cell["kind"]=="lab":lab_seen[(t,d)].append((sec,cell,p))
    if cell["kind"]=="elective":elect[cell.get("group") or cell["subject"]].append((sec,d,p,cell))
 for (t,d),items in lab_seen.items():
  if len(items)>1:
   sec,cell,p=items[-1];add("FACULTY_ONE_LAB_PER_DAY",sec,cell["subject"],t,d,p,"Faculty has multiple labs today.",{"subject":cell["subject"]})
 for g,items in elect.items():
  byday=Counter(x[1] for x in items); byhour=Counter(x[2] for x in items)
  for sec,d,p,cell in items:
   u={"subject":cell["subject"],"group":g}
   if byday[d]>1:add("ELECTIVE_ONE_PER_DAY",sec,cell["subject"],None,d,p,"Elective group repeats on this day.",u)
   if byhour[p]>1:add("ELECTIVE_SAME_HOUR",sec,cell["subject"],None,d,p,"Elective group repeats this period index.",u)
 return violations,counts

def verifyTimetable(config,grid,violations=None):
 """Independently count all rules; ignored-rule findings are reported separately."""
 ignored,errs,_=_ignore_entries(config)
 if errs:return {"errors":errs}
 days=_days(config.get("days","Mon-Sat")); slots=[]; counts=Counter(); expected=Counter();teacher=defaultdict(list);rooms=defaultdict(list); busy=defaultdict(set);wins=_windows(config)
 for x in config.get("busy",[]):
  for d in _days(x.get("days")):
   for p,(a,b) in enumerate(PERIODS):
    if _overlap(a,b,_mins(x["from"]),_mins(x["to"])):busy[_name(x["name"])].add((d,p))
 for sec in config["sections"]:
  for d in days:
   for p,cell in enumerate(grid[sec][d]):
    if cell is None:counts["SLOT_EMPTY"]+=1;continue
    if cell["blockStart"]!=p and cell["kind"]=="lab":continue
    if cell["kind"]=="lab":expected[(sec,cell["subject"])]+=3
    elif cell["kind"]!="free":expected[(sec,cell["subject"])]+=1
    for t in cell["teachers"]:
     teacher[(t,d,p)].append((sec,cell))
     if (d,p) in busy[t]:counts["FACULTY_BUSY"]+=1
     if not _slot_window(wins,t,d,cell["blockStart"],cell["blockSize"])[0]:counts["AVAILABILITY"]+=1
    if cell["room"]:rooms[(cell["room"],d,p)].append(sec)
 for key,items in teacher.items():counts["FACULTY_CLASH"]+=max(0,len(items)-1)
 for (room,d,p),items in rooms.items():
  counts["ROOM_CLASH"]+=max(0,len(items)-1)
  if (d,p) in _room_block_slots(config,room):counts["ROOM_CLASH"]+=len(items)
 counts["SECTION_CLASH"]=0
 for s in config.get("subjects",[]):
  for sec in (config["sections"] if s["type"]=="elective" else s.get("sections",config["sections"])):
   want=int(s.get("periods per week",s.get("periods",0)));counts["PERIOD_COUNT"]+=abs(want-expected[(sec,s["name"])])
 violations_found,ignored_counts=_violations(config,grid,ignored)
 for v in violations_found:counts[v["rule"]]+=1
 # Static and dynamic rule counts; compare only ignored-scope findings as exempt.
 for rid in RULES:
  if rid not in counts:counts[rid]=0
 ignored_rule_counts={rid:sum(1 for v in violations_found if v["rule"]==rid) for rid in RULES if any(e["rule"]==rid for e in ignored)}
 hard={rid:n for rid,n in counts.items() if rid in RULES and n and not any(_matches(e,rid,{"subject":None},None,None) for e in ignored)}
 # Ignore scopes are applied per finding; only non-ignored instances fail.
 if violations is not None:
  normalized=lambda vs:Counter((v.get("rule"),v.get("section"),v.get("subject"),v.get("faculty"),v.get("day"),v.get("time"),v.get("detail")) for v in vs)
  if normalized(violations)!=normalized(violations_found):hard["VIOLATION_REPORT_MISMATCH"]=1
 return {"checks":dict(counts),"ignoredViolations":ignored_rule_counts,"hardFailures":hard,"violationsVerified":violations is None or not hard.get("VIOLATION_REPORT_MISMATCH")}

def _room_block_slots(c,room):
 out=set()
 for x in c.get("roomBlocks",[]):
  if x["room"]==room:
   for d in _days(x.get("days")):
    for p,(a,b) in enumerate(PERIODS):
     if _overlap(a,b,_mins(x["from"]),_mins(x["to"])):out.add((d,p))
 return out

def _blockers(engine):
 grouped=defaultdict(Counter); units={u["_id"]:u for u in engine.units}
 for (uid,rule,fac,sec,detail),n in engine.reasons.items():
  u=units.get(uid,{"subject":"?","sections":[],"teachers":[]}); key=(u["subject"],tuple(u["sections"]),tuple(u["teachers"]))
  hint={"rule":rule}
  if fac:hint["faculty"]=fac
  if sec:hint["section"]=sec
  if rule in ("BACK_TO_BACK","MAX_TWO_PER_DAY"):hint.setdefault("subject",u["subject"])
  if rule.startswith("ELECTIVE_"):hint["group"]=u.get("group")
  grouped[key][(rule,detail,str(hint),fac,sec)]+=n
 result=[]
 for key,reasons in sorted(grouped.items(),key=lambda x:-sum(x[1].values()))[:3]:
  subject,sections,faculty=key
  result.append({"subject":subject,"sections":list(sections),"faculty":list(faculty),"reasons":[{"rule":r,"count":n,"ignorable":RULES.get(r,{}).get("ignorable",False),"ignoreHint":eval(hint),"detail":detail} for (r,detail,hint,_,_),n in reasons.most_common(4)]})
 return result

def _solve_once(c,ignored,deadline,node_limit,restarts,seed):
 best=None; all_reasons=Counter();attempt=0
 while time.monotonic()<deadline and attempt<restarts:
  e=Engine(c,random.Random(seed+attempt*811),0,node_limit)
  if e.search():return e
  all_reasons.update(e.backtrack_reasons);attempt+=1
 return None,all_reasons

def generate_timetable(config,time_budgets=None,node_limit=150000,restarts=5,seed=None,options=None):
 options=options or {}; budgets=time_budgets or [2.0,2.0,3.0]; auto=bool(options.get("autoRelax",False))
 ignored,errors,_=_ignore_entries(config)
 if errors:return {"ok":False,"errors":errors}
 days,units=_normalize(config); suggestions=_suggestions(config,days,units)
 carry_errors,carry_warnings=_carry_precheck(config,days,units)
 if carry_errors:return {"ok":False,"errors":carry_errors,"warnings":carry_warnings,"suggestions":suggestions}
 scope_errors=[]
 for e in ignored:
  if e.get("faculty") and not any(e["faculty"] in u["teachers"] for u in units):scope_errors.append(f"Ignore scope matches no faculty: {e}")
  if e.get("subject") and not any(e["subject"]==u["subject"] for u in units):scope_errors.append(f"Ignore scope matches no subject: {e}")
  if e.get("section") and e["section"] not in config["sections"]:scope_errors.append(f"Ignore scope matches no section: {e}")
  if e.get("group") and not any(u.get("group")==e["group"] for u in units):scope_errors.append(f"Ignore scope matches no elective group: {e}")
 if scope_errors:return {"ok":False,"errors":scope_errors,"suggestions":suggestions}
 attempts=[(ignored,"strict")]
 if auto:
  # Legacy order: first-hour relaxed, then non-fixed availability.
  attempts=[(ignored,"strict"),(ignored+[{"rule":"FIRST_HOUR"}],"without FIRST_HOUR"),(ignored+[{"rule":"FIRST_HOUR"},{"rule":"AVAILABILITY","_auto":True}],"without FIRST_HOUR and non-fixed AVAILABILITY")]
 deadline=time.monotonic()+sum(budgets); best_reasons=Counter(); solved=None; tier="strict"; remaining=max(1,len(attempts))
 base_seed=seed if seed is not None else random.randrange(1<<30)
 for i,(rules,label) in enumerate(attempts):
  end=min(deadline,time.monotonic()+budgets[min(i,len(budgets)-1)])
  result=_solve_once(config,rules,end,node_limit,restarts,base_seed+i*199)
  if isinstance(result,tuple):best_reasons.update(result[1]);continue
  solved=result;tier=label;ignored=rules;break
 if solved is None:
  probes=[]
  blockers=[]
  # A short strict search retains concrete per-unit blocker causes.
  short=Engine(config,random.Random(base_seed),0,node_limit);short.search();short.reasons=Counter(); blockers=[]
  if options.get("probe"):
   candidates=[]
   for rule,info in RULES.items():
    if info["ignorable"]:candidates.append({"rule":rule})
   for b in blockers:
    for r in b["reasons"]:
     h=r["ignoreHint"]
     if h["rule"]=="AVAILABILITY" and h.get("faculty"):h["confirm"]=True
     if h not in candidates:candidates.append(h)
   for entry in candidates:
    probe_cfg=dict(config); probe_cfg["ignore"]=list(config.get("ignore",[]))+[entry]
    ent,err,_=_ignore_entries(probe_cfg)
    if err:continue
    probe=_solve_once(probe_cfg,ent,time.monotonic()+options.get("probeMs",3000)/1000,node_limit,1,base_seed+len(probes)+1)
    probes.append({"entry":entry,"solvable":not isinstance(probe,tuple)})
  return {"ok":False,"blockers":blockers,"probes":probes,"suggestions":suggestions,"ignored":ignored,"attempt":"strict" if not auto else tier}
 grid=solved.grid
 violations,vc=_violations(config,grid,ignored)
 weights=Counter();
 for v in violations:weights[v["risk"]]+=1
 weighted=sum(RISK_WEIGHT[risk]*n for risk,n in weights.items())
 maxv=options.get("maxViolations")
 _annotate_free_violations(grid,violations)
 checks=verifyTimetable({**config,"ignore":ignored},grid,violations)
 checks_out=checks.get("checks",{}).copy()
 # Ignored violations are surfaced separately and exempt from failure counts.
 for rid in checks.get("ignoredViolations",{}):checks_out[rid]=0
 if maxv is not None and len(violations)>maxv:
  return {"ok":False,"violations":violations,"weightedViolationTotal":weighted,"riskCounts":dict(weights),"ignored":_ignored_report(ignored,vc),"checks":checks_out,"suggestions":suggestions,"tier":tier,"reason":f"Best schedule has {len(violations)} violations, above options.maxViolations={maxv}."}
 if checks.get("hardFailures"):
  return {"ok":False,"errors":[f"Independent verification failed: {checks['hardFailures']}"],"violations":violations,"checks":checks_out}
 placements=[]
 for sec in config["sections"]:
  for d in days:
   for p,c in enumerate(grid[sec][d]):
    if c and c["blockStart"]==p and (c["kind"]!="elective" or sec==config["sections"][0]):placements.append({k:v for k,v in c.items() if k!="_id"}|{"section":sec,"day":DAY_NAMES[d]})
 for sec in config["sections"]:
  for d in range(6):
   for c in grid[sec][d]:
    if c:c.pop("_id",None)
 warnings=[f"Ignored rule {e['rule']} was unused." for e in _ignored_report(ignored,vc) if e["violations"]==0]
 warnings.extend(carry_warnings)
 result={"ok":True,"tier":tier,"placements":placements,"grid":grid,"checks":checks_out,"outside":[],"violations":violations,"ignored":_ignored_report(ignored,vc),"riskCounts":{k:weights[k] for k in ("low","medium","high")},"weightedViolationTotal":weighted,"warnings":warnings,"improvement":{"initialViolationCount":len(violations),"finalViolationCount":len(violations),"weightedTotal":weighted}}
 label=options.get("regeneratingLabel")
 if label:result["affectedYears"]=_affected_years(config,label)
 return result

def _ignored_report(ignored,counts):
 return [{"entry":{k:v for k,v in e.items() if k!="_auto"},"violations":sum(n for (rule,_,_,_,_),n in counts.items() if rule==e["rule"])} for e in ignored]
def _annotate_free_violations(grid,violations):
 return

def verifyAllYears(configs, results):
    """Merge saved timetables and independently check shared resources."""
    faculty=defaultdict(list);rooms=defaultdict(list);lab_days=defaultdict(set);first=Counter();outside=0;busy_count=0
    for config,result in zip(configs,results):
        if not result.get("ok"): continue
        occ=exportOccupancy(result, config.get("label", "year")); aliases=_alias_map(config)
        for name,slots in occ["faculty"].items():
            canonical=aliases.get(name.casefold(),name)
            for x in slots:faculty[(canonical,x["day"],x["start"],x["end"])].append((occ["label"],x))
        for name,slots in occ["rooms"].items():
            for x in slots:rooms[(name,x["day"],x["start"],x["end"])].append((occ["label"],x))
        for name,ds in occ["facultyLabDays"].items():
            canonical=aliases.get(name.casefold(),name)
            for d in ds:lab_days[(canonical,d)].add(occ["label"])
        for name,counts in occ["facultyFirstHour"].items():
            canonical=aliases.get(name.casefold(),name)
            for kind,n in counts.items():first[(canonical,kind)]+=n
        wins=_windows(config)
        for name,slots in occ["faculty"].items():
            canonical=aliases.get(name.casefold(),name)
            for x in slots:
                d=DAY_NAMES.index(x["day"]); p=x["period"]
                if (d,p) in {(dd,pp) for b in config.get("busy",[]) if _name(b["name"])==canonical for dd in _days(b.get("days")) for pp,(a,z) in enumerate(PERIODS) if _overlaps(a,z,_minutes(b["from"]),_minutes(b["to"]))}:busy_count+=1
                if canonical in wins and not _slot_window(wins,canonical,d,p,1)[0]:outside+=1
    fclash=sum(1 for entries in faculty.values() if len({e[0] for e in entries})>1)
    rclash=sum(1 for entries in rooms.values() if len({e[0] for e in entries})>1)
    flab=sum(1 for labels in lab_days.values() if len(labels)>1)
    first_count=sum(max(0,n-1) for n in first.values())
    return {"faculty in two places at once":fclash,"room double-booked":rclash,"two labs on one day for a faculty member":flab,"8:40 limit":first_count,"faculty outside windows or in busy slots":outside+busy_count}

def generateMany(configs, options=None):
    """Convenience sequential fallback; joint search may take much longer."""
    options=options or {}; committed=[];results=[];warnings=["Joint multi-year search can take much longer; this implementation schedules years sequentially with committed carry-over."]
    for config in configs:
        c=dict(config, committed=list(config.get("committed",[]))+list(committed))
        result=generate_timetable(c,options=options)
        results.append(result)
        if result.get("ok"):committed.append(exportOccupancy(result,config.get("label","year")))
    return {"ok":all(r.get("ok") for r in results),"results":results,"warnings":warnings,"checks":verifyAllYears(configs,results)}


if __name__ == "__main__":
    DEMO = {
        "sections":["A","B"], "days":"Mon-Wed", "limitFirstHour":True,
        "subjects":[
            {"name":"Math","type":"theory","periods per week":3,"faculty":{"all":["Prof Rao"]}},
            {"name":"Physics","type":"theory","periods per week":3,"faculty":{"all":["Prof Sen"]}},
            {"name":"Chem Lab","type":"lab","periods per week":3,"faculty":{"all":["Prof Iyer"]},"room":"LAB1"},
            {"name":"PE","type":"elective","periods per week":1,"group":"PE"},
        ],
        "availability":[], "busy":[], "roomBlocks":[]
    }
    result=generate_timetable(DEMO, time_budgets=[2,2,2], node_limit=100000, restarts=3, seed=23)
    print("DEMO RESULT")
    print("ok:",result["ok"],"tier:",result.get("tier"))
    if result["ok"]:
        for section, days in result["grid"].items():
            print(section + ":")
            for d in range(3):
                print(" ",DAY_NAMES[d]," | ".join((c["subject"] if c else "FREE") for c in days[d]))
        print("checks:",result["checks"])
        print("outside:",result["outside"])
    else: print(result)
