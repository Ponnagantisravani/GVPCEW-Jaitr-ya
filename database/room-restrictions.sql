-- Expand the existing classroom inventory into the room master used by scheduling.
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS room_type text NOT NULL DEFAULT 'classroom';
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS capacity integer;
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS department_id uuid REFERENCES departments(id) ON DELETE SET NULL;
ALTER TABLE classrooms DROP CONSTRAINT IF EXISTS classrooms_room_type_check;
ALTER TABLE classrooms ADD CONSTRAINT classrooms_room_type_check CHECK(room_type IN ('classroom','lab','projects_lab','seminar_hall'));
ALTER TABLE classrooms DROP CONSTRAINT IF EXISTS classrooms_capacity_check;
ALTER TABLE classrooms ADD CONSTRAINT classrooms_capacity_check CHECK(capacity IS NULL OR capacity BETWEEN 1 AND 5000);

CREATE TABLE IF NOT EXISTS room_closed_slots (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 room_id uuid NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
 day_of_week integer NOT NULL CHECK(day_of_week BETWEEN 1 AND 6),
 period_start integer NOT NULL CHECK(period_start BETWEEN 1 AND 12),
 period_end integer NOT NULL CHECK(period_end BETWEEN period_start AND 12),
 note text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS room_closed_slots_room_day ON room_closed_slots(room_id,day_of_week,period_start,period_end);

CREATE TABLE IF NOT EXISTS subject_allowed_rooms (
 department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 subject_code text NOT NULL,
 room_id uuid NOT NULL REFERENCES classrooms(id) ON DELETE RESTRICT,
 PRIMARY KEY(department_id,subject_code,room_id)
);
CREATE INDEX IF NOT EXISTS subject_allowed_rooms_subject ON subject_allowed_rooms(department_id,subject_code);

CREATE TABLE IF NOT EXISTS section_home_rooms (
 department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 program text NOT NULL,
 academic_year text NOT NULL,
 year_number integer NOT NULL CHECK(year_number BETWEEN 1 AND 4),
 section_name text NOT NULL,
 room_id uuid REFERENCES classrooms(id) ON DELETE SET NULL,
 batch_size integer NOT NULL DEFAULT 60 CHECK(batch_size BETWEEN 1 AND 500),
 PRIMARY KEY(department_id,program,academic_year,year_number,section_name)
);

ALTER TABLE timetable_schedule_events ADD COLUMN IF NOT EXISTS room_id uuid REFERENCES classrooms(id) ON DELETE SET NULL;
UPDATE timetable_schedule_events e SET room_id=(e.metadata->>'roomId')::uuid WHERE e.room_id IS NULL AND coalesce(e.metadata->>'roomId','') ~* '^[0-9a-f-]{36}$';

-- Compatibility view: older portal modules still use classrooms as the room master.
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='classrooms' AND column_name='room_number')
    AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='classrooms' AND column_name='block')
    AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='classrooms' AND column_name='seats') THEN
  EXECUTE 'CREATE OR REPLACE VIEW rooms AS SELECT id,room_code AS name,room_type AS type,capacity,department_id,active,is_test,room_number,block,COALESCE(seats,capacity) AS seats FROM classrooms';
 ELSE
  EXECUTE 'CREATE OR REPLACE VIEW rooms AS SELECT id,room_code AS name,room_type AS type,capacity,department_id,active,is_test FROM classrooms';
 END IF;
END
$$;
