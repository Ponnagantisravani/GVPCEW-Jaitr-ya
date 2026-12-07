CREATE TABLE IF NOT EXISTS timetable_active_semesters (
 department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 program text NOT NULL DEFAULT 'B.Tech',
 academic_year text NOT NULL,
 year_number integer NOT NULL CHECK(year_number BETWEEN 1 AND 4),
 semester_number integer NOT NULL CHECK(semester_number BETWEEN 1 AND 8),
 updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(department_id,program,academic_year,year_number),
 CHECK(semester_number IN (year_number*2-1,year_number*2))
);
INSERT INTO timetable_active_semesters(department_id,program,academic_year,year_number,semester_number)
 SELECT DISTINCT department_id,'B.Tech',academic_year,year_number,year_number*2-1 FROM generation_settings
 ON CONFLICT(department_id,program,academic_year,year_number) DO NOTHING;
