# HOD syllabus: one structure per key, no versioning

The active backend uses the Neon database configured in backend/.env: neondb,
public schema, host ep-twilight-bar-b4f6vv8f-pooler.c-6.us-east-2.aws.neon.tech.
It is not a local database or a Render database. Do not run the migration against
another database. The no-version migration was applied here on 2026-12-15.

## Findings before changes

### Follow-up: generic save error on 2026-12-15

The stored 200-page CSE source PDF reproduced SQLSTATE 22003, numeric field
overflow, at the bulk semester_subjects INSERT. The structure and PDF INSERTs
had succeeded inside the transaction, then rolled back. The detail-page parser
used the last numbers from up to three pages of text as credits and periods;
one Calculus credit value was 111105160 (a bibliography number). A longer query
timeout or wider numeric column would not correct these values.

courseLoadParser.js now reads the numeric cells for a single structure-table
row, including multiline cells and the separate internal/external/total mark
columns. Detail-page fallback requires an explicit load header. It never scans
bibliography numbers as load values. Storage validates credits and periods
before checking out a client and reports invalid courses as 422.

The exact source PDF then completed all storage queries successfully against
the configured Neon database; the test intercepted COMMIT and issued ROLLBACK.
It saved 53 detected subjects in the test transaction (the pre-existing parser's
elective filtering remains unchanged). No existing structure was deleted or
updated. This test verifies persistence, not completeness of course extraction.

The HOD catalog also contains two different department IDs named CSE and
Computer Science Engineering. The existing saved structure uses the latter,
whereas the first dropdown default selected CSE. The initial selection now
prefers the unique department of the saved batch/program/regulation, honors an
explicit user selection, and displays department names under saved programs.
The existing-structure warning therefore disables Split for the saved key.

The frontend retains useful API error messages instead of replacing every
500 with a generic save failure. A persistent pg client error listener also
prevents a Neon disconnect between transaction queries from crashing Node;
transaction disconnects still roll back, discard the connection and return 503.
Writes are never replayed automatically.

Additional files changed for this follow-up:
- backend/src/config/db.js
- backend/src/config/databaseConnection.js
- backend/src/services/courseLoadParser.js
- backend/src/services/fourYearSyllabusParser.js
- backend/src/services/syllabusStructureStorage.js
- backend/tests/course-load-parser.test.js
- backend/tests/database-connection.test.js
- backend/tests/hod-syllabus-structure.test.js
- backend/tests/syllabus-structure-storage.test.js
- frontend/src/HodWorkspace.jsx
- frontend/src/syllabus-form.js
- frontend/src/hod-syllabus.css
- frontend/tests/syllabus-form.test.js
- frontend/tests/syllabus-page-render.test.js
- docs/hod-syllabus-upload-fix.md

No additional migration is required for this fix. Local Vite uses /api proxied
to http://127.0.0.1:4000, as requested; frontend has no .env override. The local
backend watcher loads the changed source. Render still needs a deployment of
the updated backend and frontend.

Follow-up validation: all 105 backend tests pass, all 7 focused frontend
syllabus/cache/cold-start tests pass, and the production frontend build passes.
GET http://localhost:5173/api/health returned 200 through the local proxy.
The unchanged saved structure still has 72 subjects and 8 semesters; a duplicate
upload receives 409 before parsing. For the CSM PDF, explicitly choose B.Tech CSM
in Program before uploading. A filename never overrides the chosen program.

PDF parsing already completed in memory before opening the transaction, and the
previous fix already used bulk PDF/subject writes. Pool limits remain max=10,
connectionTimeoutMillis=15000, query_timeout=30000. Transaction-local server
statement/lock timeouts and rollback/release handling are retained. A pg read
timeout does not by itself cancel the server statement; unsafe clients are
removed from the pool. The old post-save refresh could show a failed refresh as
an upload failure; the upload now updates its saved table directly.

The version errors came from deploying version-dependent code before its schema.
The new requirement removes structure versioning entirely, including API fields,
UI column, and both possible structure version columns. Historical migration SQL
is retained for migration-ledger compatibility. Coordinator submission/timetable
versions are separate features and remain intact.

Semesters are represented by semester_subjects.year/semester. There is no
separate semesters table. The owned semester_subjects cascade from a structure;
preferences, assignments, coordinator submissions, and timetable references still
block deletion. The entered Program dropdown value is sent and stored unchanged.

## Exact SQL order

1. Run database/hod-syllabus-cleanup-preview.sql (read-only) and review its rows.
2. BEGIN a transaction.
3. Run database/hod-syllabus-cleanup.sql. It keeps the newest structure per
   batch/program/regulation/department_id, removes unused older structures and
   owned subjects/PDFs, and aborts if protected dependencies would be removed.
4. Run database/hod-syllabus-single-structure.sql. It drops structure version
   columns, adds UNIQUE(batch,program,regulation,department_id), ensures the
   structure_id index and owned-subject cascade. The unique constraint itself
   supplies the requested four-column index.
5. COMMIT. On any error, ROLLBACK the entire transaction.

The preview on this database was []: no duplicates, no existing rows deleted.
The migration was then applied successfully. Both version columns are absent;
a rolled-back duplicate INSERT was rejected with SQLSTATE 23505 by
syllabus_structures_one_per_batch, and the existing row count remained 1.

The runner uses exactly the backend database configuration and performs steps
2-5 atomically, printing its preview before mutation:

```powershell
node backend/scripts/migrate-hod-single-structure.js
```

If a future preview is nonempty, the runner exits without mutation so its list
can be reviewed. After review, rerun with --apply-reviewed-cleanup. No such flag
was needed here. For future production deployments the schema migration is
registered; nonempty cleanup must be reviewed and run before schema migration.

The find/terminate SQL for old idle transactions is in
 database/hod-syllabus-stuck-sessions.sql. Review the first SELECT before running
termination; those queries were not executed during this update.

## Validation

148 SQL statements from the HOD routes, storage, and academic access services
passed EXPLAIN without ANALYZE against the configured database. The live API
returned a 200 listing without version fields and a 409 duplicate upload with:
A structure for 2024-2028, B.Tech CSE already exists. Delete it to upload a new one.

The backend was restarted. Tests use real PDF parsing with mocked DB clients;
the real DB uniqueness check used a transaction that was rolled back. No live
structure was deleted or replaced as part of testing. The UI render test checks
four dropdowns, duplicate-disabled Split, no Version column, and the modal/actions.
The browser layout and modal interaction should also be checked manually.

```powershell
node backend/scripts/audit-hod-syllabus-schema.js
cd backend
node --test tests/hod-syllabus-upload.test.js tests/syllabus-structure-storage.test.js tests/hod-syllabus-structure.test.js
cd ../frontend
node --test tests/syllabus-form.test.js tests/syllabus-page-render.test.js
npm.cmd run build
```

## Manual checklist

1. Refresh hod.html. To upload the existing 2024-2028 combination, delete its
   unused saved structure via the modal first. Upload once and check the parsed
   counts, Draft needs review, and that Program matches the dropdown exactly.
2. Select the same four fields. Split must be disabled and the amber duplicate
   notice visible. A direct API call must return 409.
3. Click Delete, cancel once, then confirm the red Delete button. The row must
   disappear without page reload and Split must become enabled again. Used
   structures must remain and show the dependency reason.
4. Double-click Split quickly: only one request/structure may be created.
5. Check four aligned dropdowns at desktop width, helper text below Batch,
   separate outlined Open/Delete buttons, long filename ellipsis, and matching
   file/split heights. Narrow screens should stack fields without overflow.
6. Check progress: Reading PDF locally, then actual backend Detecting semesters
   and Saving stages. A quick operation may pass through a stage between polls.
   Errors clear on retry; no database internals should appear in save/delete errors.

## Files changed for this request

- frontend/src/HodWorkspace.jsx
- frontend/src/hod-syllabus.css
- frontend/src/syllabus-form.js (new)
- frontend/tests/syllabus-form.test.js (new)
- frontend/tests/syllabus-page-render.test.js (new)
- backend/src/routes/hod.js
- backend/src/services/syllabusStructureStorage.js
- backend/src/config/productionMigrations.js
- backend/scripts/migrate-production.js
- backend/scripts/audit-hod-syllabus-schema.js
- backend/scripts/migrate-hod-single-structure.js (new)
- backend/tests/hod-syllabus-upload.test.js
- backend/tests/syllabus-structure-storage.test.js
- database/hod-syllabus-cleanup-preview.sql (new)
- database/hod-syllabus-cleanup.sql (new)
- database/hod-syllabus-single-structure.sql (new)
- docs/hod-syllabus-upload-fix.md

Removed obsolete version-only files:
- frontend/src/syllabus-version.js
- frontend/tests/syllabus-version.test.js
- backend/scripts/migrate-hod-syllabus-versions.js


Deployment and Neon SQL Editor instructions: see render-neon-deployment.md.
The standalone Neon SQL Editor bundle is database/hod-syllabus-neon.sql; review
the cleanup preview first and select the branch matching Render DATABASE_URL.
