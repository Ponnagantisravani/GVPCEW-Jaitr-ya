-- Add fields expected by the timetable run API and worker on older databases.
-- Safe to run more than once; existing run records are retained.
ALTER TABLE timetable_runs
  ADD COLUMN IF NOT EXISTS solver_stages jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS room_count_summary jsonb;
