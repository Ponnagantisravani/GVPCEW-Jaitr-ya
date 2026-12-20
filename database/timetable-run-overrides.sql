-- Additive, nullable, idempotent migration for failed-run inline fixes.
-- Safe to run on the Neon timetable-fix branch copy only; never drops or mutates existing timetable data.

alter table if exists timetable_runs
  add column if not exists run_overrides jsonb;

create table if not exists timetable_run_fix_audit (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references timetable_runs(id) on delete cascade,
  department_id uuid not null references departments(id) on delete cascade,
  applied_by uuid references users(id) on delete set null,
  fix_kind text not null,
  row_id text,
  save_as_default boolean not null default false,
  summary text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_timetable_run_fix_audit_run
  on timetable_run_fix_audit (run_id, created_at desc);
