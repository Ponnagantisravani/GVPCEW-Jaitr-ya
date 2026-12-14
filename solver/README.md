# Timetable solver service

This is a Docker-ready FastAPI + Google OR-Tools CP-SAT service for the
coordinator generator. The backend calls `POST /solve` with a normalized
timetable snapshot; `/health` is the container health check.

Each task in the request is one event. Expand a subject's periods-per-week into
one task per theory period or one task per three-period lab block. A shared
elective event lists all participating `classIds`; a split elective is supplied
as separate tasks for each student group. Fixed events use `fixedKey`, and
their corresponding entry in `fixedEvents` pins day and period. Teachers and
second persons are resource IDs, never display names.

The solver enforces class, teacher, second-person, room, and lab-venue
collisions; working days, teacher availability and weekly/daily/first-period
limits; aligned elective/Honors blocks; classroom capacity; and three-period
labs that fit within one half-day with at most three running at once. Continuous
blocks use the section classroom, need no assistant or lab room, and stay on one
side of lunch. Responses
are `feasible`, `infeasible`, or `timeout`, with a readable explanation where
there is no schedule. PostgreSQL storage and publication remain in the Node API.

Run deterministic fixture checks against the running local service with
`python solver/test_e2e.py`. The fixture is synthetic and prints PASS/FAIL for
schedule constraints plus readable failure cases.

Run locally with Docker:

```sh
docker build -t gvpcew-timetable-solver solver
docker run --rm -p 8000:8000 gvpcew-timetable-solver
```

Or install `solver/requirements.txt` and run
`python -m uvicorn solver.main:app --host 127.0.0.1 --port 8000`.

Set `TIMETABLE_SOLVER_URL=http://localhost:8000` and
`TIMETABLE_SOLVER_SECRET` in `backend/.env`, and set the same secret in the
solver process environment before starting both services. Health is available
at `http://localhost:8000/health`.

## Render

The root `render.yaml` defines this as a separate Docker web service and wires
its private host and port into the backend's `TIMETABLE_SOLVER_URL`. Set the
same `TIMETABLE_SOLVER_SECRET` in both Render services. In the
Render dashboard, create a Blueprint from this repository, supply the existing
database and app secrets requested by the API service, then deploy both
services. The solver service needs no database credentials. Check the solver's
`/health` endpoint after deployment; the API uses its private service address.
