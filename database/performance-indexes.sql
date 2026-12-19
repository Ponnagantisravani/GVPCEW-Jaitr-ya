-- Neon SQL Editor: select the branch used by Render DATABASE_URL first.
-- Normal CREATE INDEX is transactional. Schedule this on large/busy databases;
-- use CREATE INDEX CONCURRENTLY outside a transaction for a zero-write-block run.
-- Composite indexes cover the common equality filter + sort/join; do not add
-- a separate index for every selected column or duplicate primary/unique keys.
CREATE INDEX IF NOT EXISTS perf_notifications_user_created ON notifications(user_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS perf_events_starts ON events(starts_at,id);
CREATE INDEX IF NOT EXISTS perf_notices_published ON notices(published_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS perf_notices_target ON notices(target_department_id,target_academic_section_id,published_at DESC);
CREATE INDEX IF NOT EXISTS perf_students_department_active_roll ON students(department_id,active,roll_number,id);
CREATE INDEX IF NOT EXISTS perf_students_section_active_roll ON students(academic_section_id,active,roll_number,id);
CREATE INDEX IF NOT EXISTS perf_attendance_subject_date ON attendance(subject_id,attendance_date,student_id);
CREATE INDEX IF NOT EXISTS perf_attendance_student_date ON attendance(student_id,attendance_date DESC);
CREATE INDEX IF NOT EXISTS perf_marks_faculty_updated ON marks(created_by,updated_at DESC,id);
CREATE INDEX IF NOT EXISTS perf_assignments_faculty_deadline ON assignments(faculty_id,deadline DESC,id);
CREATE INDEX IF NOT EXISTS perf_assignments_section_deadline ON assignments(academic_section_id,deadline,id);
CREATE INDEX IF NOT EXISTS perf_submissions_student ON assignment_submissions(student_id,assignment_id);
CREATE INDEX IF NOT EXISTS perf_faculty_requests_created ON faculty_requests(faculty_id,created_at DESC,id);
CREATE INDEX IF NOT EXISTS perf_hod_structures_created ON syllabus_structures(department_id,created_at DESC,id);
-- Already covered by preference_sheet_recipients_faculty.
CREATE INDEX IF NOT EXISTS perf_preferences_sheet_subject ON faculty_preferences(sheet_id,semester_subject_id,faculty_id);
-- Already covered by academic_sections_department_id_year_number_semester_number_key.
CREATE INDEX IF NOT EXISTS perf_faculty_department_active ON faculty(department_id,active,user_id);
CREATE INDEX IF NOT EXISTS perf_subjects_department_code ON subjects(department_id,code);
CREATE INDEX IF NOT EXISTS perf_sessions_section_expires ON attendance_sessions(academic_section_id,expires_at) WHERE stopped_at IS NULL;
CREATE INDEX IF NOT EXISTS perf_sheet_audit_history ON assignment_sheet_audit_log(sheet_id,id DESC);
CREATE INDEX IF NOT EXISTS perf_users_name_id ON users(full_name,id);
