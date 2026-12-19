-- Additive coordinator metadata for the automatic timetable flow.
-- HOD-owned syllabus and assignment rows are never updated by this migration.
-- The existing coordinator_assignment_sheets JSON remains available as the
-- manual-mode copy; normalized records below hold only coordinator metadata.

CREATE TABLE IF NOT EXISTS coordinator_sheet_settings (
  sheet_id uuid PRIMARY KEY
    REFERENCES coordinator_assignment_sheets(id) ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'manual'
    CHECK (mode IN ('linked','manual')),
  linked_structure_id uuid
    REFERENCES syllabus_structures(id) ON DELETE RESTRICT,
  last_reviewed_submission_id uuid
    REFERENCES hod_assignment_submissions(id) ON DELETE SET NULL,
  last_reviewed_submission_version integer
    CHECK (last_reviewed_submission_version IS NULL OR last_reviewed_submission_version > 0),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS coordinator_subject_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sheet_id uuid NOT NULL
    REFERENCES coordinator_assignment_sheets(id) ON DELETE CASCADE,
  semester_subject_id uuid
    REFERENCES semester_subjects(id) ON DELETE RESTRICT,
  manual_subject_key text,
  legacy_type text NOT NULL DEFAULT '',
  solver_type text CHECK (solver_type IN ('theory','lab','continuous')),
  block_length integer CHECK (block_length IS NULL OR block_length >= 2),
  confirmed boolean NOT NULL DEFAULT false,
  row_state text NOT NULL DEFAULT 'active'
    CHECK (row_state IN ('active','changed_by_hod','removed_by_hod','unmapped')),
  last_hod_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(last_hod_snapshot) = 'object'),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (semester_subject_id IS NOT NULL AND manual_subject_key IS NULL)
    OR (semester_subject_id IS NULL AND manual_subject_key IS NOT NULL
        AND length(trim(manual_subject_key)) > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS coordinator_subject_settings_hod_row
  ON coordinator_subject_settings(sheet_id,semester_subject_id)
  WHERE semester_subject_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS coordinator_subject_settings_manual_row
  ON coordinator_subject_settings(sheet_id,manual_subject_key)
  WHERE manual_subject_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS coordinator_subject_settings_sheet_state
  ON coordinator_subject_settings(sheet_id,row_state,confirmed);

CREATE TABLE IF NOT EXISTS coordinator_elective_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sheet_id uuid NOT NULL
    REFERENCES coordinator_assignment_sheets(id) ON DELETE CASCADE,
  block_key text NOT NULL,
  name text NOT NULL DEFAULT '',
  year_of_study integer NOT NULL CHECK (year_of_study BETWEEN 1 AND 4),
  semester integer NOT NULL CHECK (semester BETWEEN 1 AND 8),
  periods_per_week numeric(5,2) NOT NULL DEFAULT 0
    CHECK (periods_per_week >= 0),
  same_time_for_all_sections boolean NOT NULL DEFAULT true,
  not_at_first_period boolean NOT NULL DEFAULT true,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(sheet_id,block_key,year_of_study,semester)
);

CREATE TABLE IF NOT EXISTS coordinator_elective_block_courses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  block_id uuid NOT NULL
    REFERENCES coordinator_elective_blocks(id) ON DELETE CASCADE,
  subject_setting_id uuid NOT NULL
    REFERENCES coordinator_subject_settings(id) ON DELETE RESTRICT,
  sort_order integer NOT NULL DEFAULT 0,
  teacher_override_id uuid REFERENCES faculty(id) ON DELETE SET NULL,
  confirmed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(block_id,subject_setting_id),
  UNIQUE(block_id,sort_order)
);

CREATE TABLE IF NOT EXISTS coordinator_section_teacher_overrides (
  subject_setting_id uuid NOT NULL
    REFERENCES coordinator_subject_settings(id) ON DELETE CASCADE,
  section_id uuid NOT NULL
    REFERENCES academic_sections(id) ON DELETE CASCADE,
  staff_role text NOT NULL DEFAULT 'main'
    CHECK (staff_role IN ('main','assistant')),
  faculty_id uuid NOT NULL
    REFERENCES faculty(id) ON DELETE RESTRICT,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(subject_setting_id,section_id,staff_role)
);

CREATE TABLE IF NOT EXISTS timetable_run_rule_overrides (
  run_id uuid NOT NULL REFERENCES timetable_runs(id) ON DELETE CASCADE,
  rule_id uuid NOT NULL REFERENCES timetable_rules(id) ON DELETE RESTRICT,
  saved_mode text NOT NULL CHECK (saved_mode IN ('strict','preferred','ignored')),
  run_mode text NOT NULL CHECK (run_mode IN ('strict','preferred','ignored')),
  changed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(run_id,rule_id)
);

CREATE INDEX IF NOT EXISTS timetable_run_rule_overrides_rule
  ON timetable_run_rule_overrides(rule_id,created_at DESC);
