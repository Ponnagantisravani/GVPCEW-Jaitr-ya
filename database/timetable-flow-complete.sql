-- Complete end-to-end Academic Coordinator timetable flow additions.
-- Strictly additive and idempotent (safe to re-run); no drops, deletes, or updates to existing data.

ALTER TABLE timetable_runs
  ADD COLUMN IF NOT EXISTS phase text NOT NULL DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS elapsed_ms integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS strict_met jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS preferred_broken jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS best_draft jsonb,
  ADD COLUMN IF NOT EXISTS cancel_requested boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS lease_owner text,
  ADD COLUMN IF NOT EXISTS lease_until timestamptz,
  ADD COLUMN IF NOT EXISTS suggestion_actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS solver_stages jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS room_count_summary jsonb;

CREATE INDEX IF NOT EXISTS timetable_runs_worker_queue
  ON timetable_runs(status, created_at, lease_until);

CREATE TABLE IF NOT EXISTS timetable_run_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES timetable_runs(id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 1,
  payload jsonb NOT NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(run_id, revision)
);

ALTER TABLE timetable_run_drafts
  ADD COLUMN IF NOT EXISTS room_assignments jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS checker_report jsonb;

CREATE TABLE IF NOT EXISTS timetable_run_audit_log (
  id bigserial PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES timetable_runs(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL CHECK(action IN ('suggestion_accepted','suggestion_ignored','cancelled','draft_changed','published')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS timetable_run_audit_recent
  ON timetable_run_audit_log(run_id, created_at DESC);

ALTER TABLE timetable_schedule_versions
  ADD COLUMN IF NOT EXISTS run_id uuid REFERENCES timetable_runs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS room_count_rule text,
  ADD COLUMN IF NOT EXISTS signed_document_name text;

CREATE TABLE IF NOT EXISTS timetable_signed_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES timetable_schedule_versions(id) ON DELETE CASCADE,
  department_id uuid REFERENCES departments(id) ON DELETE CASCADE,
  academic_year text,
  semester_number integer,
  file_name text NOT NULL,
  mime_type text NOT NULL DEFAULT 'application/pdf',
  file_size integer NOT NULL DEFAULT 0,
  content_base64 text NOT NULL,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(version_id)
);

CREATE INDEX IF NOT EXISTS timetable_signed_documents_scope
  ON timetable_signed_documents(department_id, academic_year, semester_number, uploaded_at DESC);
