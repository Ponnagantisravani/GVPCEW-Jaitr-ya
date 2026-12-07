-- Lab course review controls. The existing sections column is already text[];
-- saved assignments therefore already use the section array format.
ALTER TABLE lab_courses
 ADD COLUMN IF NOT EXISTS periods_per_week integer NOT NULL DEFAULT 1
 CHECK(periods_per_week BETWEEN 1 AND 4);

-- Preserve each existing course's weekly load when the stepper is introduced.
UPDATE lab_courses x
 SET periods_per_week=coalesce(
  (SELECT greatest(1,least(4,coalesce(nullif(sj->>'periodsPerWeek','')::numeric,1)::int))
   FROM coordinator_assignment_sheets c,
        jsonb_array_elements(c.data->'years') y,
        jsonb_array_elements(y->'semesters') t,
        jsonb_array_elements(t->'subjects') sj
   WHERE c.department_id=x.department_id AND c.program=x.program AND c.academic_year=x.academic_year
    AND sj->>'code'=x.course_code AND (y->>'year')::int=x.year_number
    AND (t->>'semester')::int=x.semester_number AND lower(sj->>'type')='lab' LIMIT 1),
  (SELECT greatest(1,least(4,coalesce(ss.periods_per_week,1)::int))
   FROM syllabus_structures st JOIN semester_subjects ss ON ss.structure_id=st.id
   WHERE st.department_id=x.department_id AND st.program=x.program AND ss.subject_code=x.course_code
    AND ss.year=x.year_number AND ss.semester=x.semester_number
   ORDER BY st.confirmed_at DESC NULLS LAST,st.created_at DESC LIMIT 1),1)
 WHERE x.periods_per_week=1;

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
