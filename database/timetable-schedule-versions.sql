-- Versioned timetable storage. The existing `timetable` table remains the
-- compatibility projection consumed by existing pages while the versioned
-- schedule becomes authoritative for generated timetables.
ALTER TABLE semester_subjects ADD COLUMN IF NOT EXISTS elective_block_key text;
ALTER TABLE room_allotments ADD COLUMN IF NOT EXISTS timetable_version_id uuid;

CREATE TABLE IF NOT EXISTS timetable_schedule_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  academic_year text NOT NULL,
  semester_number integer NOT NULL CHECK(semester_number BETWEEN 1 AND 8),
  structure_id uuid REFERENCES syllabus_structures(id) ON DELETE SET NULL,
  handoff_submission_id uuid REFERENCES hod_assignment_submissions(id) ON DELETE SET NULL,
  coordinator_sheet_id uuid REFERENCES coordinator_assignment_sheets(id) ON DELETE SET NULL,
  version_number integer NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','out_of_date')),
  settings_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  solver_input jsonb NOT NULL DEFAULT '{}'::jsonb,
  solver_result jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  published_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  UNIQUE(department_id,academic_year,semester_number,version_number)
);
ALTER TABLE timetable_schedule_versions
 ADD COLUMN IF NOT EXISTS coordinator_sheet_id uuid REFERENCES coordinator_assignment_sheets(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS timetable_schedule_versions_scope
 ON timetable_schedule_versions(department_id,academic_year,semester_number,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS timetable_schedule_one_published_scope
 ON timetable_schedule_versions(department_id,academic_year,semester_number) WHERE status='published';

CREATE OR REPLACE FUNCTION mark_timetable_out_of_date_on_hod_handoff() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE timetable_schedule_versions SET status='out_of_date',updated_at=now()
 WHERE structure_id=NEW.structure_id AND status='published' AND semester_number IN
  (SELECT DISTINCT CASE WHEN (item->>'semester')::integer % 2=1 THEN 1 ELSE 2 END FROM jsonb_array_elements(NEW.snapshot->'semesters') item);
 UPDATE timetable SET status='draft',updated_at=now() WHERE generated_version_id IN
  (SELECT id FROM timetable_schedule_versions WHERE structure_id=NEW.structure_id AND status='out_of_date' AND semester_number IN
   (SELECT DISTINCT CASE WHEN (item->>'semester')::integer % 2=1 THEN 1 ELSE 2 END FROM jsonb_array_elements(NEW.snapshot->'semesters') item));
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS hod_handoff_stales_timetable ON hod_assignment_submissions;
CREATE TRIGGER hod_handoff_stales_timetable AFTER INSERT ON hod_assignment_submissions FOR EACH ROW EXECUTE FUNCTION mark_timetable_out_of_date_on_hod_handoff();

CREATE TABLE IF NOT EXISTS timetable_schedule_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES timetable_schedule_versions(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  event_type text NOT NULL CHECK(event_type IN ('class','elective_block','fixed')),
  semester_subject_id uuid REFERENCES semester_subjects(id) ON DELETE RESTRICT,
  subject_id uuid REFERENCES subjects(id) ON DELETE RESTRICT,
  title text NOT NULL,
  day_of_week integer NOT NULL CHECK(day_of_week BETWEEN 1 AND 6),
  period_start integer NOT NULL CHECK(period_start BETWEEN 1 AND 12),
  period_end integer NOT NULL CHECK(period_end BETWEEN period_start AND 12),
  entry_type text NOT NULL DEFAULT 'class' CHECK(entry_type IN ('class','lab','library','counselling','other')),
  lab_venue_id uuid REFERENCES lab_venues(id) ON DELETE SET NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE(version_id,event_key),
  CHECK(entry_type<>'lab' OR period_end-period_start=2)
);
CREATE INDEX IF NOT EXISTS timetable_schedule_events_version_time
 ON timetable_schedule_events(version_id,day_of_week,period_start,period_end);

CREATE TABLE IF NOT EXISTS timetable_schedule_event_sections (
  event_id uuid NOT NULL REFERENCES timetable_schedule_events(id) ON DELETE CASCADE,
  academic_section_id uuid NOT NULL REFERENCES academic_sections(id) ON DELETE CASCADE,
  PRIMARY KEY(event_id,academic_section_id)
);
CREATE INDEX IF NOT EXISTS timetable_schedule_event_sections_section
 ON timetable_schedule_event_sections(academic_section_id,event_id);

CREATE TABLE IF NOT EXISTS timetable_schedule_event_staff (
  event_id uuid NOT NULL REFERENCES timetable_schedule_events(id) ON DELETE CASCADE,
  faculty_id uuid NOT NULL REFERENCES faculty(id) ON DELETE RESTRICT,
  staff_role text NOT NULL CHECK(staff_role IN ('main','second_person','assistant')),
  PRIMARY KEY(event_id,faculty_id),
  UNIQUE(event_id,staff_role,faculty_id)
);
CREATE INDEX IF NOT EXISTS timetable_schedule_event_staff_faculty
 ON timetable_schedule_event_staff(faculty_id,event_id);

CREATE TABLE IF NOT EXISTS timetable_schedule_event_rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES timetable_schedule_events(id) ON DELETE CASCADE,
  classroom_id uuid NOT NULL REFERENCES classrooms(id) ON DELETE RESTRICT,
  room_role text NOT NULL DEFAULT 'classroom' CHECK(room_role IN ('classroom','lab')),
  UNIQUE(event_id,classroom_id)
);
CREATE OR REPLACE FUNCTION enforce_timetable_event_room_limit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.room_role='lab' AND (SELECT count(*) FROM timetable_schedule_event_rooms WHERE event_id=NEW.event_id AND room_role='lab' AND id<>NEW.id)>=2 THEN
  RAISE EXCEPTION 'A lab venue can use at most two rooms';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS timetable_event_room_limit ON timetable_schedule_event_rooms;
CREATE TRIGGER timetable_event_room_limit BEFORE INSERT OR UPDATE ON timetable_schedule_event_rooms FOR EACH ROW EXECUTE FUNCTION enforce_timetable_event_room_limit();

CREATE TABLE IF NOT EXISTS timetable_schedule_elective_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES timetable_schedule_events(id) ON DELETE CASCADE,
  group_key text NOT NULL,
  group_name text NOT NULL,
  semester_subject_id uuid NOT NULL REFERENCES semester_subjects(id) ON DELETE RESTRICT,
  faculty_id uuid NOT NULL REFERENCES faculty(id) ON DELETE RESTRICT,
  UNIQUE(event_id,group_key),
  UNIQUE(event_id,semester_subject_id,faculty_id)
);
CREATE TABLE IF NOT EXISTS timetable_schedule_elective_group_sections (
  group_id uuid NOT NULL REFERENCES timetable_schedule_elective_groups(id) ON DELETE CASCADE,
  academic_section_id uuid NOT NULL REFERENCES academic_sections(id) ON DELETE CASCADE,
  PRIMARY KEY(group_id,academic_section_id)
);
CREATE TABLE IF NOT EXISTS timetable_schedule_elective_group_rooms (
  group_id uuid NOT NULL REFERENCES timetable_schedule_elective_groups(id) ON DELETE CASCADE,
  classroom_id uuid NOT NULL REFERENCES classrooms(id) ON DELETE RESTRICT,
  PRIMARY KEY(group_id,classroom_id)
);

-- An elective block key is defined on semester_subjects and shared by its
-- offered alternatives. One confirmed choice per student and block is stored.
CREATE TABLE IF NOT EXISTS student_elective_choices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  academic_section_id uuid NOT NULL REFERENCES academic_sections(id) ON DELETE CASCADE,
  block_key text NOT NULL,
  semester_subject_id uuid NOT NULL REFERENCES semester_subjects(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'confirmed' CHECK(status IN ('pending','confirmed','withdrawn')),
  confirmed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(student_id,block_key)
);
CREATE INDEX IF NOT EXISTS student_elective_choices_subject
 ON student_elective_choices(semester_subject_id,status,academic_section_id);
CREATE TABLE IF NOT EXISTS timetable_schedule_elective_group_students (
  group_id uuid NOT NULL REFERENCES timetable_schedule_elective_groups(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  elective_choice_id uuid NOT NULL REFERENCES student_elective_choices(id) ON DELETE RESTRICT,
  PRIMARY KEY(group_id,student_id)
);
ALTER TABLE timetable_schedule_elective_group_students
 DROP CONSTRAINT IF EXISTS timetable_schedule_elective_group_students_elective_choice_id_key;

CREATE TABLE IF NOT EXISTS timetable_schedule_locked_cells (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES timetable_schedule_versions(id) ON DELETE CASCADE,
  academic_section_id uuid REFERENCES academic_sections(id) ON DELETE CASCADE,
  faculty_id uuid REFERENCES faculty(id) ON DELETE CASCADE,
  classroom_id uuid REFERENCES classrooms(id) ON DELETE CASCADE,
  elective_group_id uuid REFERENCES timetable_schedule_elective_groups(id) ON DELETE CASCADE,
  day_of_week integer NOT NULL CHECK(day_of_week BETWEEN 1 AND 6),
  period integer NOT NULL CHECK(period BETWEEN 1 AND 12),
  event_id uuid REFERENCES timetable_schedule_events(id) ON DELETE SET NULL,
  locked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  locked_at timestamptz NOT NULL DEFAULT now(),
  CHECK(num_nonnulls(academic_section_id,faculty_id,classroom_id,elective_group_id)>0),
  UNIQUE NULLS NOT DISTINCT(version_id,academic_section_id,faculty_id,classroom_id,elective_group_id,day_of_week,period)
);

ALTER TABLE timetable ADD COLUMN IF NOT EXISTS generated_version_id uuid REFERENCES timetable_schedule_versions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS timetable_generated_version ON timetable(generated_version_id) WHERE generated_version_id IS NOT NULL;
ALTER TABLE generation_runs ADD COLUMN IF NOT EXISTS schedule_version_id uuid REFERENCES timetable_schedule_versions(id) ON DELETE SET NULL;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='room_allotments_timetable_version_fk') THEN
  ALTER TABLE room_allotments ADD CONSTRAINT room_allotments_timetable_version_fk FOREIGN KEY(timetable_version_id) REFERENCES timetable_schedule_versions(id) ON DELETE SET NULL;
 END IF;
END $$;
