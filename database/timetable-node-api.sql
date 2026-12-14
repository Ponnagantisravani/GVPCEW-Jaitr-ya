-- Durable Node API jobs and editable drafts for the timetable solver.
ALTER TABLE timetable_runs
  ADD COLUMN IF NOT EXISTS phase text NOT NULL DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS elapsed_ms integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS strict_met jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS preferred_broken jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS best_draft jsonb,
  ADD COLUMN IF NOT EXISTS cancel_requested boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS lease_owner text,
  ADD COLUMN IF NOT EXISTS lease_until timestamptz,
  ADD COLUMN IF NOT EXISTS suggestion_actions jsonb NOT NULL DEFAULT '[]'::jsonb;

UPDATE timetable_runs SET phase=status WHERE phase='queued' AND status<>'queued';
UPDATE timetable_runs SET lease_until=now() WHERE status IN ('solving','improving') AND lease_until IS NULL;
CREATE INDEX IF NOT EXISTS timetable_runs_worker_queue ON timetable_runs(status,created_at,lease_until);

CREATE TABLE IF NOT EXISTS timetable_run_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES timetable_runs(id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 1,
  payload jsonb NOT NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(run_id,revision)
);

CREATE TABLE IF NOT EXISTS timetable_run_audit_log (
  id bigserial PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES timetable_runs(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL CHECK(action IN ('suggestion_accepted','suggestion_ignored','cancelled','draft_changed','published')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS timetable_run_audit_recent ON timetable_run_audit_log(run_id,created_at DESC);
