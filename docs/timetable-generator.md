# Generate Timetable

## Existing storage and readers

Before versioned generation, published periods lived in `timetable`. Student
and faculty My Timetable, faculty student-view, class timetable, coordinator
management, and Room Allotment read this table or its related projections.
HOD-confirmed subjects and faculty assignments come from
`hod_assignment_submissions` and the syllabus/assignment tables. Student
elective choices did not have a durable table.

Generated schedules now live in `timetable_schedule_versions` and the related
event, staff, room, section, elective-group, roster, and locked-cell tables.
`generation_runs` stores the exact input and solver result. On Publish, the
backend also writes legacy `timetable` rows for existing integrations. The
versioned read path supplies the complete lab staff/room and parallel elective
details; student reads include only their confirmed elective group. HOD
handoffs stale the published schedule for the affected semester. Publish also
marks affected Room Allotment data out of date and creates notifications.

The extension is in `database/timetable-schedule-versions.sql` and is included
in production migrations. To apply it locally, run:

```powershell
npm.cmd run db:migrate:timetable-configuration --prefix backend
npm.cmd run db:migrate:timetable-schedule-versions --prefix backend
```

## Solver service

`solver/` contains a FastAPI service using Google OR-Tools CP-SAT. Its
contract is `GET /health` and JSON `POST /solve`. The request carries years,
periods, classes, subject tasks, teacher availability and limits, rooms, lab
venues, second persons, elective groups, fixed events, locked cells, previous
placements, preference weights, a time limit, and a reproducible seed.

The solver checks teacher, class, room, second-person and lab-venue conflicts;
weekly/daily/first-period caps; availability; elective and Honors alignment;
room capacity; and three-period labs within one half-day with at most three
running at once. It uses weighted preferences for first-period fairness,
subject repeats, teacher gaps, consecutive classes, stability and room
continuity. Timeouts return a distinct readable message rather than claiming
the input is impossible.

Run locally from the repository root:

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r solver\requirements.txt
python -m uvicorn solver.main:app --host 127.0.0.1 --port 8000
```

Set `TIMETABLE_SOLVER_URL=http://127.0.0.1:8000` in `backend/.env`, then run
the backend and frontend in separate terminals:

```powershell
npm.cmd run dev:timetable-solver
npm.cmd run dev --prefix backend
npm.cmd run dev --prefix frontend
```

The solver dependencies must be installed from `solver/requirements.txt` once.
The local Kubernetes deployment builds and starts the solver automatically as
the `gvpcew-timetable-solver` Service; the backend uses that in-cluster address
instead of the host loopback URL.

Docker is also supported:

```powershell
docker build -t gvpcew-timetable-solver solver
docker run --rm -p 8000:8000 gvpcew-timetable-solver
```

The root `render.yaml` defines the solver as a separate Docker web service and
passes its private host/port to the API as `TIMETABLE_SOLVER_URL`. To deploy,
create a Render Blueprint from this repository, supply the API's existing
database and app secrets, and deploy both services. The solver needs no
database credentials. Verify `/health` after deployment. The template is
prepared, but no external Render deployment was made from this workspace.

## Coordinator and student flow

1. In the Academic Coordinator portal, open **Generate Timetable** and select
   a confirmed HOD handoff and semester.
2. Set working days, period timings, lunch and period counts. Continue to
   teacher availability, then rules and checks.
3. Press **Generate timetable**. The page shows progress, readable infeasible
   causes, or a friendly retry message if the solver cannot be reached. A
   feasible run is stored as a draft and summarized on the page.
4. Open **Generate and Review**. Switch between class, teacher, room and
   elective-group views; move events, lock cells, or regenerate around locks.
   Publish the reviewed draft to update the legacy timetable projection and
   notify affected faculty and students.
5. Students open **My Timetable** and can confirm one offered elective per
   block. Each student sees only the selected elective group after Publish.

## Verification

With the solver running at `127.0.0.1:8000`, run:

```powershell
python solver/test_e2e.py
npm.cmd run test:timetable-generation:e2e --prefix backend
```

The solver test prints PASS/FAIL for the 14-class II/III/IV fixture, the 11
rooms, three shared lab venues, teacher/class/room/second-person clashes,
weekly periods, labs, aligned electives, Honors, availability, and readable
failure cases. The API E2E test uses a confirmed local HOD handoff, exercises
Generate, draft review, locking, regenerate, Publish, compatibility rows,
student elective selection/privacy and solver-unreachable messaging. It runs
inside a database transaction and rolls back all test data on exit.

The API E2E test uses the local handoff available in this workspace. The
separate 14-class solver fixture is synthetic: no original sample timetable
workbook or email attachment with II/III/IV CSE source rows was available.
Replace that fixture with the source data when it is supplied.
