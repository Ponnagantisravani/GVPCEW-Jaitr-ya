CREATE TABLE IF NOT EXISTS timetable_manual_inputs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 academic_year text NOT NULL,
 semester_number integer NOT NULL CHECK (semester_number BETWEEN 1 AND 2),
 data jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_by uuid REFERENCES users(id) ON DELETE SET NULL,
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(department_id, academic_year, semester_number)
);
