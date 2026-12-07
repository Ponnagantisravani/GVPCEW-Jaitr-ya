-- Coordinator supplied generation inputs are versioned by department, year,
-- semester and academic year so that a new semester never overwrites history.
CREATE TABLE IF NOT EXISTS generation_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  academic_year text NOT NULL,
  semester_number integer NOT NULL CHECK (semester_number BETWEEN 1 AND 8),
  year_number integer NOT NULL CHECK (year_number BETWEEN 1 AND 4),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(department_id, academic_year, semester_number, year_number)
);

CREATE TABLE IF NOT EXISTS teacher_availability (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  academic_year text NOT NULL,
  semester_number integer NOT NULL CHECK (semester_number BETWEEN 1 AND 8),
  faculty_id uuid NOT NULL REFERENCES faculty(id) ON DELETE CASCADE,
  availability jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(department_id, academic_year, semester_number, faculty_id)
);

CREATE TABLE IF NOT EXISTS generation_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  program text NOT NULL DEFAULT 'B.Tech CSE',
  academic_year text NOT NULL,
  semester_number integer NOT NULL CHECK (semester_number BETWEEN 1 AND 8),
  rules jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(department_id, program, academic_year, semester_number)
);
ALTER TABLE generation_rules ADD COLUMN IF NOT EXISTS program text NOT NULL DEFAULT 'B.Tech CSE';
ALTER TABLE generation_rules DROP CONSTRAINT IF EXISTS generation_rules_department_id_academic_year_semester_number_key;
CREATE UNIQUE INDEX IF NOT EXISTS generation_rules_program_scope ON generation_rules(department_id,program,academic_year,semester_number);

CREATE TABLE IF NOT EXISTS generation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  academic_year text NOT NULL,
  semester_number integer NOT NULL CHECK (semester_number BETWEEN 1 AND 8),
  inputs_snapshot jsonb NOT NULL,
  result_snapshot jsonb,
  status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','solving','succeeded','infeasible','failed')),
  solve_time_ms integer,
  explanation text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE generation_runs ADD COLUMN IF NOT EXISTS result_snapshot jsonb;

CREATE INDEX IF NOT EXISTS generation_settings_scope ON generation_settings(department_id, academic_year, semester_number);
CREATE INDEX IF NOT EXISTS teacher_availability_scope ON teacher_availability(department_id, academic_year, semester_number);
CREATE INDEX IF NOT EXISTS generation_runs_scope ON generation_runs(department_id, academic_year, semester_number, created_at DESC);

-- Room-fit validation needs a capacity on the existing classroom inventory.
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS capacity integer;
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
