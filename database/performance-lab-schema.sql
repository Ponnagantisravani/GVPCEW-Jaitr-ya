-- Apply once before deploying. Formerly run at the first Labs page request.
ALTER TABLE lab_courses ADD COLUMN IF NOT EXISTS custom_course_name text;
ALTER TABLE lab_courses ADD COLUMN IF NOT EXISTS periods_per_week integer NOT NULL DEFAULT 1 CHECK(periods_per_week BETWEEN 1 AND 4);
ALTER TABLE lab_courses ALTER COLUMN lab_id DROP NOT NULL;
ALTER TABLE labs ADD COLUMN IF NOT EXISTS rooms_count integer NOT NULL DEFAULT 1 CHECK(rooms_count BETWEEN 1 AND 100);
ALTER TABLE labs ADD COLUMN IF NOT EXISTS year_numbers integer[] NOT NULL DEFAULT ARRAY[1,2,3,4];
CREATE TABLE IF NOT EXISTS lab_course_exclusions (
 department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 program text NOT NULL,academic_year text NOT NULL,lab_id uuid NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
 course_code text NOT NULL,year_number integer NOT NULL,semester_number integer NOT NULL,
 sections text[] NOT NULL DEFAULT ARRAY[]::text[],periods_per_week integer NOT NULL DEFAULT 1 CHECK(periods_per_week BETWEEN 1 AND 4),
 PRIMARY KEY(department_id,program,academic_year,lab_id,course_code,year_number,semester_number)
);
ALTER TABLE lab_course_exclusions ADD COLUMN IF NOT EXISTS sections text[] NOT NULL DEFAULT ARRAY[]::text[];
ALTER TABLE lab_course_exclusions ADD COLUMN IF NOT EXISTS periods_per_week integer NOT NULL DEFAULT 1 CHECK(periods_per_week BETWEEN 1 AND 4);
CREATE TABLE IF NOT EXISTS app_data_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now());
DO $$ BEGIN
 INSERT INTO app_data_migrations(name) VALUES('lab-periods-to-blocks-v1') ON CONFLICT DO NOTHING;
 IF FOUND THEN
  UPDATE lab_courses SET periods_per_week=1 WHERE periods_per_week=3;
  UPDATE lab_course_exclusions SET periods_per_week=1 WHERE periods_per_week=3;
 END IF;
END $$;
