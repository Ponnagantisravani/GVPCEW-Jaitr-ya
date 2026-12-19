# Backend and frontend performance audit

## Results and measurement limits

The application creates ONE shared pg Pool at startup in config/db.js; no request
creates a Pool. Its existing Neon pooled/TLS configuration, 15-second connection
timeout, 30-second query timeout, max 10, and safe acquisition retry are retained.
Migrations and diagnostic scripts are separate processes; they are not per-request
application pools.

Static inventory: 268 route handlers. Baseline: 59 read-only HTTP samples.
Final profile: 81 read-only samples, all HTTP 200. These use one available account
per role against the configured Neon database. The raw reports retain query
counts, elapsed time, response size, role, path and status. No passwords/JWTs or
student/faculty row data are in the reports.

Counts INCLUDE authentication, scopes, and transaction control when applicable.
They are SQL round trips, not PostgreSQL internal subplans. Concurrent queries
count separately. Each row below describes that API request, not a complete
browser click containing several requests. Failed-before routes are explicitly
marked; extra pages without a baseline are not assigned invented before counts.
The static route inventory is not a runtime query-count claim for every branch
of all 268 handlers. Production logs now measure those branches when exercised.

Timings include the test-machine-to-Neon network. They are single observations,
not p50/p95 Render load tests, and are affected by fresh TLS connections, pool
warmth, and Neon startup. Many simple queries took about 280–320 ms including
network transport. Do not attribute that whole duration to slow SQL execution.
The indexes below were NOT applied, so reported changes are code-only results.

## Page/operation summary

| Page or operation | Before SQL round trips | After SQL round trips | Evidence |
|---|---:|---:|---|
| Dashboard tiles, every role | 6 | 2 | Measured, includes auth |
| Admin academic setup/catalog | 9 | 2 | Measured |
| Coordinator academic setup/catalog | 10 | 3 | Measured |
| HOD Syllabus Structure own initial loader | 14 across 4 HTTP requests | 8 across 2 HTTP requests | Sum of measured endpoints; common shell requests excluded |
| Other HOD workflow initial loader | 14 across 4 HTTP requests | 11 across 3 HTTP requests | Sum of measured endpoints; excludes later detail reads |
| Faculty workspace | 9 | 9 | Same reads; last independent query now runs with the others |
| Reports | 2 Admin / 3 Coordinator | 2 / 3 | SQL uses grouped joins instead of repeated per-department subscans |
| Eligible unchanged repeat GET | Full request again | 0 while memory cache is fresh | Client cache tests; keys include session, role, target, params |
| Notification create/mark-read + list refresh | 4 | 2 | Route inspection; local list update eliminates GET |
| Attendance save with N distinct students and explicit section | 2N+5 | 6 | Static route count + bulk helper tests; no live grades/attendance mutated |
| Marks save with N distinct students and explicit section | N+5 | 6 | Static route count + bulk helper tests |
| Student import row writes, N students and U linked accounts | N+U | 1 | One data-modifying CTE synchronizes users too |
| Student import section setup | 2 queries per distinct section, plus missing inserts | 2 lookups plus at most 1 bulk insert | Import tests; at most 4 helper queries including row writes |
| HOD confirmation, N PDF subjects / A subject-section pairs | 4N+A+8 | 12 or 13 | Static full-route count; 6/7 helper queries, plus auth/scope/BEGIN/COMMIT |
| Room import, R rooms / C closed slots | 2R+C write queries | 2 or 3 | Bulk room/closed-slot tests; transaction/auth/scope are additional |
| Section bootstrap | One INSERT per section | 1 bulk INSERT | Code inspection |
| Labs first request | 10 schema/data mutations plus normal reads | 0 schema/data mutations | Moved to one-time migration; final valid Labs request measured 13 read queries |
| Catalog insert / faculty assignment update follow-up refresh | 9/10 catalog queries | 0 | Updated affected collection in place |
| HOD subject save/delete follow-up refresh | Subject GET plus full loader | 0 | Updated subject and structure counts in place |

For HOD, 14 = sheets(3)+structures(3)+catalog(5)+overview(3). The Syllabus page
needs only structures(3)+catalog(5); it no longer requests sheets/overview.
The common HOD shell also avoids its old generic dashboard request followed by
an extra overview request. These loader totals are separate from per-route rows.

## Before/after query counts for sampled pages

| Role | Page/API | Before | After | HTTP before → after | Note |
|---|---|---:|---:|---|---|
| admin | Dashboard | 6 | 2 | 200 → 200 |  |
| admin | Subjects | 2 | 2 | 200 → 200 |  |
| admin | Notices | 2 | 2 | 200 → 200 |  |
| admin | Events | 2 | 2 | 200 → 200 |  |
| admin | Notifications | 2 | 2 | 200 → 200 |  |
| admin | Timetable | 2 | 2 | 200 → 200 |  |
| admin | Users | 2 | 2 | 200 → 200 |  |
| admin | Reports | 2 | 2 | 200 → 200 |  |
| admin | Student directory | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| admin | Faculty directory | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| admin | Syllabus publications | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| admin | Academic calendar | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| admin | Exam schedule | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| academic_coordinator | Dashboard | 6 | 2 | 200 → 200 |  |
| academic_coordinator | Subjects | 2 | 2 | 200 → 200 |  |
| academic_coordinator | Notices | 2 | 2 | 200 → 200 |  |
| academic_coordinator | Events | 2 | 2 | 200 → 200 |  |
| academic_coordinator | Notifications | 2 | 2 | 200 → 200 |  |
| academic_coordinator | Timetable | 4 | 4 | 200 → 200 |  |
| academic_coordinator | Reports | 3 | 3 | 200 → 200 |  |
| academic_coordinator | Assignment sheets | 4 | 4 | 200 → 200 |  |
| academic_coordinator | Coordinator inbox | 3 | 3 | 200 → 200 |  |
| academic_coordinator | Rooms and Labs | — | 13 | — → 200 | Supplemental sample; no valid before measurement |
| academic_coordinator | Syllabus publications | — | 4 | — → 200 | Supplemental sample; no valid before measurement |
| academic_coordinator | Academic calendar | — | 4 | — → 200 | Supplemental sample; no valid before measurement |
| academic_coordinator | Exam schedule | — | 4 | — → 200 | Supplemental sample; no valid before measurement |
| hod | Dashboard | 6 | 2 | 200 → 200 |  |
| hod | Subjects | 2 | 2 | 200 → 200 |  |
| hod | Notices | 2 | 2 | 200 → 200 |  |
| hod | Events | 2 | 2 | 200 → 200 |  |
| hod | Notifications | 2 | 2 | 200 → 200 |  |
| hod | Timetable | 2 | 2 | 200 → 200 |  |
| hod | Syllabus list | 3 | 3 | 200 → 200 |  |
| hod | HOD catalog | 5 | 5 | 200 → 200 |  |
| hod | Preference sheets | 3 | 3 | 200 → 200 |  |
| hod | HOD overview | 3 | 3 | 200 → 200 |  |
| hod | Syllabus publications | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| hod | Academic calendar | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| hod | Exam schedule | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| faculty | Dashboard | 6 | 2 | 200 → 200 |  |
| faculty | Subjects | 2 | 2 | 200 → 200 |  |
| faculty | Notices | 2 | 2 | 200 → 200 |  |
| faculty | Events | 2 | 2 | 200 → 200 |  |
| faculty | Notifications | 2 | 2 | 200 → 200 |  |
| faculty | Timetable | 4 | 4 | 200 → 200 |  |
| faculty | Faculty workspace | 9 | 9 | 200 → 200 |  |
| faculty | Subject preferences | 5 | 5 | 200 → 200 |  |
| faculty | Syllabus publications | — | 2 | — → 200 | Supplemental sample; no valid before measurement |
| faculty | Academic calendar | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| faculty | Exam schedule | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| student | Dashboard | 6 | 2 | 200 → 200 |  |
| student | Subjects | 2 | 2 | 200 → 200 |  |
| student | Notices | 2 | 2 | 200 → 200 |  |
| student | Events | 2 | 2 | 200 → 200 |  |
| student | Notifications | 2 | 2 | 200 → 200 |  |
| student | Timetable | 4 | 4 | 500 → 200 | Before failed; query counts are not a speed comparison |
| student | Student dashboard | 1 | 7 | 403 → 200 | Before failed; query counts are not a speed comparison |
| student | Student profile | 1 | 3 | 403 → 200 | Before failed; query counts are not a speed comparison |
| student | Student attendance | 1 | 3 | 403 → 200 | Before failed; query counts are not a speed comparison |
| student | Student marks | 1 | 3 | 403 → 200 | Before failed; query counts are not a speed comparison |
| student | Student assignments | 1 | 3 | 403 → 200 | Before failed; query counts are not a speed comparison |
| student | Student leave-requests | 1 | 3 | 403 → 200 | Before failed; query counts are not a speed comparison |
| student | Student faculty | 1 | 3 | 403 → 200 | Before failed; query counts are not a speed comparison |
| student | Syllabus publications | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| student | Academic calendar | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| student | Exam schedule | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| student_coordinator | Dashboard | 6 | 2 | 200 → 200 |  |
| student_coordinator | Subjects | 2 | 2 | 200 → 200 |  |
| student_coordinator | Notices | 2 | 2 | 200 → 200 |  |
| student_coordinator | Events | 2 | 2 | 200 → 200 |  |
| student_coordinator | Notifications | 2 | 2 | 200 → 200 |  |
| student_coordinator | Timetable | 2 | 2 | 200 → 200 |  |
| student_coordinator | Student dashboard | 7 | 7 | 200 → 200 |  |
| student_coordinator | Student profile | 3 | 3 | 200 → 200 |  |
| student_coordinator | Syllabus publications | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| student_coordinator | Academic calendar | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| student_coordinator | Exam schedule | — | 3 | — → 200 | Supplemental sample; no valid before measurement |
| admin | Academic setup | 9 | 2 | 200 → 200 |  |
| admin | Section assignment options | — | 2 | — → 200 | Supplemental sample; no valid before measurement |
| academic_coordinator | Academic setup | 10 | 3 | 200 → 200 |  |
| academic_coordinator | Section assignment options | — | 3 | — → 200 | Supplemental sample; no valid before measurement |

The baseline directory probe mistakenly used /students/directory; it returned
403 and is not a valid baseline for /students. The final probe uses /students.
Its failed baseline is retained in performance-before.json rather than rewritten.

## Every implemented change

- Structured request timing logs: request ID, method, path/route, HTTP status,
  wall time, SQL count, cumulative DB-client time. X-DB-Query-Count and Server-Timing
  headers make browser/CLI profiling possible. Morgan's duplicate access log was
  removed. Timing covers all routes, including health and errors.
- All pg Client queries are instrumented, including transaction clients and
  callback/promise forms; queries over 200 ms log a parameter-free SQL shape.
  Literal strings/numbers and bind values are not logged. Background queries are
  timed too, with no HTTP request ID. No production EXPLAIN ANALYZE is run.
- Dashboard counts use one scalar-aggregate SELECT. Catalogs use one scoped
  JSON-aggregate SELECT rather than checking out 7–8 connections at once.
- Catalog responses omit the full student roster by default. Student pickers
  opt in to bounded pages. Reports use grouped joins; faculty workspace runs its
  seventh independent read in the same Promise.all.
- Attendance plus audit rows use one writable CTE; marks use one bulk upsert.
  Imports bulk-create missing sections, bulk-upsert students, and bulk-update
  linked accounts. Room imports, closed slots, section bootstrap and syllabus
  confirmation use bulk writes inside their existing transactions.
- Department access is memoized only within the same request and DB client.
  Authorization is not cached across server requests; revocation checks remain.
- Labs no longer runs ALTER TABLE, CREATE TABLE or data normalization while
  serving a page. The migration preserves the old normalization as a recorded
  one-time data step; later valid values are not re-normalized on every restart.
- Fixed early-return transaction paths in management subject creation and
  student editing that previously could release a client still in a transaction.
- Fixed student self-service being rejected by an earlier directory router;
  directory resources and writes still enforce their original access checks.
  Fixed an unused timetable bind parameter, DISTINCT ordering in the student
  faculty list, and an extra HOD syllabus bind parameter found during profiling.
- Compression uses a 1 KB threshold and level 4. PDFs, ZIPs and event streams
  are excluded. Hashed build assets are immutable for a year; HTML stays fresh.
- GET /health performs no SQL; /health?db=1 executes SELECT 1 and returns 503 if
  unavailable. /api/health retains DB readiness for the existing cold-start
  client. Health responses are no-store. The Render API health path is /health.
- Users, notifications, notices, events, student directory and catalog student
  pickers have bounded SQL limit/offset pages (default 100, max 500), stable ID
  tie-breaks, nextOffset and hasMore. No COUNT query is added to page lists.
  Consumers expose Load more controls rather than silently discarding records.
- Client memory caching/deduplication is bounded to 100 entries and isolated by
  session, role, URL, target and parameters. Dashboard TTL is 10 seconds,
  notifications 3 seconds, reference/catalog lists 30 seconds. Live attendance,
  progress, auth, binary responses and cancellation-bearing requests bypass it.
  Writes, including ambiguous failed writes, invalidate the cache. Data returned
  to components is cloned so one view cannot mutate another's cached objects.
- Loading skeletons cover the main shell, lazy pages, notifications and roster
  fetches. Notification create/read, catalog create/assignment changes, student
  deactivation and HOD subject operations update affected rows locally.
- Five optional heavy pages are code-split with lazy/Suspense. Main portal JS
  decreased from about 1,048 KB (296 KB gzip) to 441 KB (109 KB gzip). Shared
  runtime chunks still load; deferred page/XLSX chunks load only when needed.

## Indexes and migrations: run on the correct Neon branch

Select the project/branch whose Connect URI matches the backend DATABASE_URL,
not Render Postgres. Database name alone does not identify a Neon branch.
The current profile target is ep-twilight-bar-b4f6vv8f-pooler.c-6.us-east-2.aws.neon.tech, database neondb.

1. Run performance-lab-schema.sql in a transaction before deploying code. It
   preserves the setup formerly done during requests and records its one-time
   data normalization. Review that step if the branch has custom legacy values.
2. Run performance-indexes.sql. It contains 20 new composite/partial indexes for
   the actual filter/join/order paths. Two redundant proposals were removed
   after inspecting existing index prefixes. Existing primary/unique indexes
   remain untouched. Every proposed column was checked against this schema.
3. Both files are registered for the migration runner, including safe handling
   of legacy ledger adoption. Render free services do not execute pre-deploy
   commands; use Neon SQL Editor for the intended branch and then deploy.

Use BEGIN; SET LOCAL lock_timeout='10s'; followed by the file and COMMIT; in
Neon SQL Editor. On error issue ROLLBACK. Normal CREATE INDEX blocks writes while
building; for a genuinely large busy table use CREATE INDEX CONCURRENTLY outside
a transaction, one command at a time. No index or data migration was applied by
this audit. Do not add an index per arbitrary predicate column: composite and
existing indexes cover many columns already, while extra indexes slow writes.

The index audit includes table sizes/estimated rows and existing prefix coverage.
The largest current relation is syllabi (about 13 MB); attendance/marks history
is small on this branch. This is not a representative production-scale load test.

## Verification and scope

Full backend suite: 99/99 passed with test concurrency limited to one. The first
parallel run had a Windows process crash in timetable-batch-term.test.js; that
file also passed separately. Full frontend suite: 60/66 passed. Six assertion
failures remain in the untouched coordinator-elective-block.test.js and
mobile-attendance.test.js fixtures (shared-teacher markup, attendance counts,
and default-class selectors). They reproduced when those files ran separately;
the corresponding components and tests have no working-tree changes. They were
not rewritten to hide the failures. Focused performance/cache/health/bulk suites
and the frontend production build pass.

Tests cover isolation of query counters, 200 ms logging without bind data,
compression, optional DB health, pagination, bounded import/save queries,
authorization, cached reads and invalidation, and SSR rendering. Fifteen new
bulk SQL statements were planned against Neon using EXPLAIN without executing
writes. The final profile has no non-200 responses for its sampled valid routes.
No live grades, attendance, student imports, room imports or confirmations were
executed. No Render deployment or real Render sleep/wake load test was performed.

This inventory does not claim that all conditional timetable-generation paths,
modal variants and 268 handlers were load-tested. Some data-dependent loops in
publication/timetable workflows remain review candidates in the route inventory;
dependent state transitions cannot be safely replaced by blind Promise.all.
Lists other than the explicitly named paginated endpoints retain their current
contracts. Use the instrumentation to collect real usage and extend coverage
before claiming every possible list or workflow is fully optimized.

## Reproduce

From backend: node scripts/profile-pages.js after; node scripts/profile-catalog.js;
node scripts/audit-performance-indexes.js; node scripts/validate-performance-sql.js.
The profiler is read-only. Do not rerun 'before' with the new code expecting an
old-code baseline; the saved before report is the original measurement.
Use request logs and Server-Timing for every other route/page in production.

## Files changed for this performance task

- backend/package.json
- backend/package-lock.json
- backend/src/app.js
- backend/src/config/db.js
- backend/src/config/productionMigrations.js
- backend/src/routes/portal.js
- backend/src/routes/faculty.js
- backend/src/routes/health.js
- backend/src/routes/hod.js
- backend/src/routes/labSetup.js
- backend/src/routes/management.js
- backend/src/routes/notifications.js
- backend/src/routes/roomAllotment.js
- backend/src/routes/student.js
- backend/src/routes/studentDirectory.js
- backend/src/routes/syllabus.js
- backend/src/routes/timetable.js
- backend/src/services/academicAccess.js
- backend/src/services/performanceMetrics.js
- backend/src/services/facultyBulkSave.js
- backend/src/services/studentBulkImport.js
- backend/src/services/roomBulkSave.js
- backend/src/services/confirmSyllabus.js
- backend/src/services/managementCatalog.js
- backend/src/utils/pagination.js
- backend/scripts/migrate-production.js
- backend/scripts/profile-pages.js
- backend/scripts/profile-catalog.js
- backend/scripts/performance-route-inventory.js
- backend/scripts/audit-performance-indexes.js
- backend/scripts/validate-performance-sql.js
- backend/scripts/build-performance-report.js
- backend/tests/performance.test.js
- backend/tests/health-performance.test.js
- backend/tests/bulk-import-performance.test.js
- frontend/src/api.js
- frontend/src/request-cache.js
- frontend/src/LoadingSkeleton.jsx
- frontend/src/loading-skeleton.css
- frontend/src/RoleDashboards.jsx
- frontend/src/LiveWorkspaces.jsx
- frontend/src/StudentManagement.jsx
- frontend/src/HodWorkspace.jsx
- frontend/tests/request-cache.test.js
- frontend/tests/api-cold-start.test.js
- database/performance-indexes.sql
- database/performance-lab-schema.sql
- render.yaml
- docs/performance-before.json
- docs/performance-after.json
- docs/performance-route-inventory.json
- docs/performance-index-audit.json
- docs/performance-audit.md

Installing compression also updated generated backend/node_modules/.package-lock.json.
Other pre-existing working-tree changes from earlier tasks were preserved.
