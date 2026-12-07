CREATE TABLE IF NOT EXISTS labs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 room_id uuid NOT NULL UNIQUE REFERENCES classrooms(id) ON DELETE CASCADE,
 name text NOT NULL,
 type text NOT NULL CHECK(type IN ('lab','projects_lab')),
 seats integer CHECK(seats IS NULL OR seats BETWEEN 1 AND 5000),
 rooms_count integer NOT NULL DEFAULT 1 CHECK(rooms_count BETWEEN 1 AND 100),
 year_numbers integer[] NOT NULL DEFAULT ARRAY[1,2,3,4],
 department_id uuid REFERENCES departments(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE labs ADD COLUMN IF NOT EXISTS rooms_count integer NOT NULL DEFAULT 1 CHECK(rooms_count BETWEEN 1 AND 100);
ALTER TABLE labs ADD COLUMN IF NOT EXISTS year_numbers integer[] NOT NULL DEFAULT ARRAY[1,2,3,4];

INSERT INTO labs(room_id,name,type,seats,department_id)
SELECT id,coalesce(nullif(room_name,''),room_code),room_type,capacity,department_id
FROM classrooms WHERE room_type IN ('lab','projects_lab')
ON CONFLICT(room_id) DO UPDATE SET name=excluded.name,type=excluded.type,seats=excluded.seats,department_id=excluded.department_id;

CREATE OR REPLACE FUNCTION sync_classroom_lab_master() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.room_type IN ('lab','projects_lab') THEN
  INSERT INTO labs(room_id,name,type,seats,department_id)
  VALUES(NEW.id,coalesce(nullif(NEW.room_name,''),NEW.room_code),NEW.room_type,NEW.capacity,NEW.department_id)
  ON CONFLICT(room_id) DO UPDATE SET name=excluded.name,type=excluded.type,seats=excluded.seats,department_id=excluded.department_id,updated_at=now();
 ELSE
  DELETE FROM labs WHERE room_id=NEW.id;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS classrooms_sync_lab_master ON classrooms;
CREATE TRIGGER classrooms_sync_lab_master AFTER INSERT OR UPDATE OF room_type,room_name,room_code,capacity,department_id ON classrooms FOR EACH ROW EXECUTE FUNCTION sync_classroom_lab_master();

ALTER TABLE timetable_schedule_events ADD COLUMN IF NOT EXISTS lab_id uuid REFERENCES labs(id) ON DELETE SET NULL;
UPDATE timetable_schedule_events e SET lab_id=l.id FROM labs l WHERE e.lab_id IS NULL AND l.room_id=e.room_id;
ALTER TABLE timetable ADD COLUMN IF NOT EXISTS lab_id uuid REFERENCES labs(id) ON DELETE SET NULL;
ALTER TABLE timetable DISABLE TRIGGER timetable_manual_reservation_mirror;
UPDATE timetable t SET lab_id=l.id FROM labs l WHERE t.lab_id IS NULL AND l.room_id=t.classroom_id;
ALTER TABLE timetable ENABLE TRIGGER timetable_manual_reservation_mirror;

CREATE TABLE IF NOT EXISTS lab_closed_slots (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 lab_id uuid NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
 day integer NOT NULL CHECK(day BETWEEN 1 AND 6),
 half_day text NOT NULL CHECK(half_day IN ('forenoon','afternoon')),
 note text NOT NULL DEFAULT '',
 UNIQUE(lab_id,day,half_day)
);

INSERT INTO lab_closed_slots(lab_id,day,half_day,note)
SELECT l.id,s.day_of_week,CASE WHEN s.period_start<=3 THEN 'forenoon' ELSE 'afternoon' END,
       string_agg(nullif(s.note,''),'; ')
FROM labs l JOIN room_closed_slots s ON s.room_id=l.room_id
GROUP BY l.id,s.day_of_week,CASE WHEN s.period_start<=3 THEN 'forenoon' ELSE 'afternoon' END
ON CONFLICT(lab_id,day,half_day) DO NOTHING;

CREATE TABLE IF NOT EXISTS lab_courses (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 lab_id uuid NOT NULL REFERENCES labs(id) ON DELETE RESTRICT,
 department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 program text NOT NULL,
 academic_year text NOT NULL,
 course_code text NOT NULL,
 year_number integer NOT NULL CHECK(year_number BETWEEN 1 AND 4),
 semester_number integer NOT NULL CHECK(semester_number BETWEEN 1 AND 8),
 custom_course_name text,
 sections text[] NOT NULL DEFAULT ARRAY[]::text[],
 updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(lab_id,department_id,program,academic_year,course_code,year_number,semester_number)
);
ALTER TABLE lab_courses ADD COLUMN IF NOT EXISTS custom_course_name text;
CREATE INDEX IF NOT EXISTS lab_courses_by_course ON lab_courses(department_id,program,course_code);
