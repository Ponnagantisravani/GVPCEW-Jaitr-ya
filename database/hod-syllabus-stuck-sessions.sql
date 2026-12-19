-- Inspect first. Run this as the application's database user (or an admin).
SELECT pid,usename,application_name,state,now()-xact_start AS transaction_age,
 wait_event_type,wait_event,query
FROM pg_stat_activity
WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid()
 AND state IN ('idle in transaction','idle in transaction (aborted)')
ORDER BY xact_start;

-- Terminate only stale syllabus-related transactions older than five minutes.
-- This rolls back their uncommitted changes. Legacy sessions may lack app name.
SELECT pid,pg_terminate_backend(pid) AS terminated
FROM pg_stat_activity
WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid()
 AND state IN ('idle in transaction','idle in transaction (aborted)')
 AND now()-xact_start>interval '5 minutes'
 AND (application_name='gvpcew-campus-portal'
  OR query ~* '(syllabus_structures|semester_subjects|syllabi)');
