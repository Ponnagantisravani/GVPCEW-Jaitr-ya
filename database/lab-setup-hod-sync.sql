-- Pool based lab assignments do not need a physical lab master row. Existing
-- legacy assignments retain their lab_id; new assignments are backed by the
-- main_pool_id in lab_course_rooms.
ALTER TABLE lab_courses ALTER COLUMN lab_id DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS lab_courses_pool_assignment_scope
  ON lab_courses(department_id, program, academic_year, course_code, year_number, semester_number)
  WHERE lab_id IS NULL;
