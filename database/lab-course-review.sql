-- Lab course review controls. The existing sections column is already text[];
-- saved assignments therefore already use the section array format.
ALTER TABLE lab_courses
 ADD COLUMN IF NOT EXISTS periods_per_week integer NOT NULL DEFAULT 1
 CHECK(periods_per_week BETWEEN 1 AND 4);

-- This value is the number of three-period lab blocks per section per week.
-- Keep this migration additive: recomputing it from HOD contact periods each
-- time migrations run would overwrite a coordinator's saved block count.

CREATE TABLE IF NOT EXISTS lab_course_exclusions (
 department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 program text NOT NULL,
 academic_year text NOT NULL,
 lab_id uuid NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
 course_code text NOT NULL,
 year_number integer NOT NULL CHECK(year_number BETWEEN 1 AND 4),
 semester_number integer NOT NULL CHECK(semester_number BETWEEN 1 AND 8),
 sections text[] NOT NULL DEFAULT ARRAY[]::text[],
 periods_per_week integer NOT NULL DEFAULT 1 CHECK(periods_per_week BETWEEN 1 AND 4),
 PRIMARY KEY(department_id,program,academic_year,lab_id,course_code,year_number,semester_number)
);
ALTER TABLE lab_course_exclusions ADD COLUMN IF NOT EXISTS sections text[] NOT NULL DEFAULT ARRAY[]::text[];
ALTER TABLE lab_course_exclusions ADD COLUMN IF NOT EXISTS periods_per_week integer NOT NULL DEFAULT 1 CHECK(periods_per_week BETWEEN 1 AND 4);
