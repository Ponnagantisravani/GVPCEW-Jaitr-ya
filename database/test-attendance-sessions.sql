-- Additive metadata for manually configured local test sessions.
create table if not exists test_attendance_session_details (
  session_id uuid primary key references attendance_sessions(id) on delete cascade,
  subject_name text not null,
  section_label text not null,
  class_year text not null,
  session_type text not null check (session_type in ('theory','lab')),
  created_by uuid not null references users(id) on delete restrict,
  status text not null default 'active' check (status in ('active','closed')),
  created_at timestamptz not null default now()
);

alter table test_attendance_session_details
  add column if not exists status text not null default 'active'
  check (status in ('active','closed'));

create index if not exists test_attendance_sessions_by_created
  on test_attendance_session_details(created_at desc);
