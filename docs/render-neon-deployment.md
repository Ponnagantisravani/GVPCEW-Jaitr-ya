# Render frontend/backend with Neon PostgreSQL

## Confirmed test target

The selected target remains LOCAL: browser http://localhost:5173, API /api,
Vite proxy http://127.0.0.1:4000. The running Vite server reports VITE_API_URL
unset, and http://localhost:5173/api/health returned the GVPCEW backend with
database=ok. Browser builds ignore the native app's Render API default.

No hosted Render settings or deployment were changed or inspected. For a separate
Render frontend service, set the frontend BUILD variable to the backend actually
being tested, for example VITE_API_URL=https://YOUR-BACKEND.onrender.com/api.
Rebuild/redeploy after changing VITE_API_URL: changing a runtime variable cannot
rewrite an already-built Vite bundle. A root URL is normalized to /api. Leave
VITE_API_URL unset only when /api is served/proxied on the frontend origin.
Vite's dev proxy does not exist in a production static build. Set the backend's
ALLOWED_ORIGINS to the exact Render frontend HTTPS origin (plus any intended
local test origins). Verify the browser Network tab request URL and that its
/health response identifies gvpcew-attendance-backend, database=ok.

## Neon connection

Set DATABASE_URL on the Render BACKEND, never in VITE_* variables:

```text
postgresql://USER:PASSWORD@ep-YOUR-ENDPOINT-pooler.REGION.aws.neon.tech/neondb?sslmode=require
```

Use the URI copied from Neon Connect with pooled connections enabled, on the
intended project/branch. Existing backend/.env currently targets
ep-twilight-bar-b4f6vv8f-pooler.c-6.us-east-2.aws.neon.tech, database neondb.
This is not Render Postgres and no Supabase port substitution is appropriate.
The helper validates -pooler and sslmode=require on Neon endpoints. It retains
the original environment URI, but removes SSL URL parameters from the COPY given
to pg so they cannot override ssl: { rejectUnauthorized: false }.

Pool: connectionTimeoutMillis=15000, query_timeout=30000, max=10. Local Postgres
development still disables TLS. The current Neon client socket was verified as
encrypted TLSv1.3. pg_stat_ssl through a pooler can describe its upstream socket;
it is not proof of whether the application-to-pooler socket uses TLS.

Connection acquisition retries exactly once after a connection/network failure,
before any SQL or transaction starts. Credentials, uniqueness violations, query
timeouts, and already-started transactions are not replayed. This preserves the
no-duplicate upload behavior when a COMMIT response is lost.

## Cold starts

The API client shares one health probe across concurrent initial requests and
caches readiness for five minutes. A probe may wait up to 90 seconds for Render
to wake, with one retry on network failures or HTTP 502/503/504. The HOD page
shows Waking up the server after four seconds, or when retrying. Authentication
and mutation requests wait until health confirms both the API and database.

Actual GET/HEAD requests may retry once on connection failures, with a 90-second
retry timeout. POST/PUT/PATCH/DELETE are never automatically replayed after
dispatch. Check saved structures before manually retrying an ambiguous upload.
The database query timeout stays 30 seconds; the larger HTTP health allowance
does not extend transactions or database statements.

The waking notice can appear only after the frontend JavaScript loads; it cannot
replace Render's own waiting screen while a frontend web service is asleep.
The readiness probe is on-demand, not a recurring keep-awake job.

The API entry in render.yaml now uses plan: free and no preDeployCommand. The
optional solver entry is still a separate paid starter service. Do not apply the
blueprint expecting every listed service to be free. No Render deployment was
performed by this change.

## Neon SQL Editor migrations

1. Inspect Render backend DATABASE_URL privately. In Neon, select the project and
   branch whose Connect dialog shows the matching endpoint; choose neondb and
   the backend's database role. Database name alone does NOT identify a branch.
2. Run database/hod-syllabus-cleanup-preview.sql and review its deletion list.
3. Copy the ENTIRE database/hod-syllabus-neon.sql into Neon SQL Editor and run it
   as one query. It includes BEGIN, cleanup, no-version schema migration, COMMIT,
   and a neondb name guard. If anything fails, issue ROLLBACK and investigate;
   do not run the final COMMIT separately after an error.
4. Verify both structure version columns are absent and the uniqueness
   constraint exists:

```sql
SELECT current_database(), current_schema(), current_user;
SELECT column_name FROM information_schema.columns
WHERE table_schema='public' AND table_name='syllabus_structures'
  AND column_name IN ('version','version_number'); -- zero rows
SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
WHERE conrelid='public.syllabus_structures'::regclass
  AND conname='syllabus_structures_one_per_batch';
```

The bundled SQL is a snapshot of hod-syllabus-cleanup.sql followed by
hod-syllabus-single-structure.sql. It needs no psql commands, filesystem access,
Render shell, or paid pre-deploy feature. The SQL name guard cannot prove the
branch: the endpoint match in step 1 is essential. The previous no-version
migration is already applied to the currently configured local backend's Neon
target; no migration was rerun during this cold-start update.

## Check

- Request /api/health through the chosen frontend and confirm the actual target.
- Simulate a failed connection: exactly one retry, then a useful error.
- Open HOD after an idle period: one shared health request, waking notice while
  slow, and the saved list appears when ready.
- Upload once: one POST. A lost POST response must not produce another POST.
- Duplicate uploads must remain blocked by the four-field unique constraint.

Automated checks cover pool settings/SSL, bounded acquisition retry, shared health
readiness, read retry versus non-replayed uploads, API URL selection, and existing
syllabus behavior. A real Render idle/wake cycle has not been exercised here.
