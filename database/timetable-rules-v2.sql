-- Step 2 additive data model. Existing room, lab-pool, availability and
-- published timetable stores remain authoritative for existing consumers.

ALTER TABLE teacher_availability
  ADD COLUMN IF NOT EXISTS availability_mode text NOT NULL DEFAULT 'custom',
  ADD COLUMN IF NOT EXISTS day_period_matrix jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS legacy_availability jsonb;
ALTER TABLE teacher_availability DROP CONSTRAINT IF EXISTS teacher_availability_mode_check;
ALTER TABLE teacher_availability ADD CONSTRAINT teacher_availability_mode_check
  CHECK (availability_mode IN ('anytime','mornings','afternoons','only_these_times','busy_at_these_times','custom'));
ALTER TABLE teacher_availability DROP CONSTRAINT IF EXISTS teacher_availability_matrix_check;
ALTER TABLE teacher_availability ADD CONSTRAINT teacher_availability_matrix_check
  CHECK (jsonb_typeof(day_period_matrix)='object');

CREATE OR REPLACE FUNCTION timetable_availability_grid(source jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE d integer; p integer; preset text; allowed boolean; days jsonb; slots jsonb; blocked jsonb; matrix jsonb:='{}'::jsonb; row_value jsonb;
BEGIN
 preset:=lower(coalesce(source->>'preset','custom'));
 days:=CASE WHEN jsonb_typeof(source->'days')='array' THEN source->'days' ELSE '[1,2,3,4,5,6]'::jsonb END;
 slots:=coalesce(source->'availableSlots',source->'customSlots','[]'::jsonb);
 blocked:=coalesce(source->'unavailableSlots',source->'blockedSlots','[]'::jsonb);
 FOR d IN 1..6 LOOP
  row_value:='{}'::jsonb;
  FOR p IN 1..7 LOOP
   allowed:=days @> jsonb_build_array(d) OR days @> jsonb_build_array(d::text);
   IF preset IN ('mornings','mornings_only') THEN allowed:=allowed AND p BETWEEN 1 AND 3; END IF;
   IF preset IN ('afternoons','afternoons_only') THEN allowed:=allowed AND p BETWEEN 5 AND 7; END IF;
   IF preset IN ('only','only_these_times','custom') AND jsonb_typeof(slots)='array' THEN
    IF jsonb_array_length(slots)>0 THEN
     allowed:=allowed AND EXISTS(SELECT 1 FROM jsonb_array_elements(slots) slot
       WHERE jsonb_typeof(slot)='array' AND (slot->>0)=d::text AND (slot->>1)=p::text);
    END IF;
   END IF;
   IF jsonb_typeof(blocked)='array' THEN
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(blocked) slot
       WHERE jsonb_typeof(slot)='array' AND (slot->>0)=d::text AND (slot->>1)=p::text) THEN allowed:=false; END IF;
   END IF;
   row_value:=row_value||jsonb_build_object(p::text,allowed);
  END LOOP;
  matrix:=matrix||jsonb_build_object(d::text,row_value);
 END LOOP;
 RETURN matrix;
END $$;
ALTER TABLE teacher_availability ALTER COLUMN day_period_matrix
 SET DEFAULT timetable_availability_grid('{}'::jsonb);

-- Keep the legacy JSON byte-for-byte (as JSONB) while exposing a regular
-- six-day, seven-period grid. Unknown legacy keys are reported for review.
CREATE TABLE IF NOT EXISTS teacher_availability_migration_report (
 id bigserial PRIMARY KEY,
 availability_id uuid NOT NULL REFERENCES teacher_availability(id) ON DELETE CASCADE,
 source_value jsonb NOT NULL,
 understood boolean NOT NULL DEFAULT false,
 explanation text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(availability_id)
);
UPDATE teacher_availability
 SET legacy_availability=availability,
     availability_mode=CASE lower(coalesce(availability->>'preset',''))
       WHEN 'any' THEN 'anytime' WHEN 'anytime' THEN 'anytime' WHEN 'mornings' THEN 'mornings' WHEN 'mornings_only' THEN 'mornings'
       WHEN 'afternoons' THEN 'afternoons' WHEN 'afternoons_only' THEN 'afternoons'
       WHEN 'only' THEN 'only_these_times' WHEN 'only_these_times' THEN 'only_these_times'
       WHEN 'busy' THEN 'busy_at_these_times' WHEN 'busy_at_these_times' THEN 'busy_at_these_times'
       ELSE 'custom' END,
     day_period_matrix=CASE WHEN day_period_matrix='{}'::jsonb THEN timetable_availability_grid(availability)
       ELSE day_period_matrix END
 WHERE legacy_availability IS NULL;
INSERT INTO teacher_availability_migration_report(availability_id,source_value,understood,explanation)
SELECT id,availability,
       jsonb_typeof(availability)='object' AND
       NOT (availability ?| ARRAY['timingText','firstPeriodLimit','maxPerWeek','maxPerDay']),
       CASE WHEN jsonb_typeof(availability)='object' AND
         NOT (availability ?| ARRAY['timingText','firstPeriodLimit','maxPerWeek','maxPerDay'])
         THEN 'Legacy time windows were mapped to the 6 by 7 grid; the complete source JSON remains available.'
         ELSE 'Some legacy fields need coordinator review; the complete source JSON remains available.' END
FROM teacher_availability ON CONFLICT(availability_id) DO NOTHING;

-- The legacy rooms view already exposes type/capacity. Add the requested
-- labels to the canonical classrooms table without changing existing codes.
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS room_number text;
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS block text;
ALTER TABLE classrooms ADD COLUMN IF NOT EXISTS seats integer;
UPDATE classrooms SET room_number=coalesce(room_number,room_code),
 block=coalesce(block,building_name),seats=coalesce(seats,capacity);
ALTER TABLE classrooms DROP CONSTRAINT IF EXISTS classrooms_seats_check;
ALTER TABLE classrooms ADD CONSTRAINT classrooms_seats_check CHECK(seats IS NULL OR seats BETWEEN 1 AND 5000);
CREATE OR REPLACE VIEW rooms AS
 SELECT id,room_code AS name,room_type AS type,capacity,department_id,active,is_test,
        room_number,block,coalesce(seats,capacity) AS seats
 FROM classrooms;

-- Existing lab_venues + lab_venue_rooms are the editable pool store. This
-- normalized view gives new code pair members by room id and keeps the old API
-- and lab_course_rooms foreign keys intact.
-- Keep the pool view column-compatible when this additive migration is replayed
-- after later room setup migrations.
ALTER TABLE lab_venues ADD COLUMN IF NOT EXISTS block text;
ALTER TABLE lab_venues ADD COLUMN IF NOT EXISTS seats integer;
ALTER TABLE lab_venues ADD COLUMN IF NOT EXISTS sections_at_time integer NOT NULL DEFAULT 1;
ALTER TABLE lab_venues ADD COLUMN IF NOT EXISTS used_together boolean NOT NULL DEFAULT false;
CREATE OR REPLACE VIEW lab_pools AS
 SELECT v.id,v.venue_name AS name,v.year_numbers,v.subject_codes,v.active,
        coalesce(array_agg(c.id ORDER BY c.room_code) FILTER (WHERE c.id IS NOT NULL),'{}'::uuid[]) AS room_ids,
        coalesce(array_agg(c.room_code ORDER BY c.room_code) FILTER (WHERE c.id IS NOT NULL),'{}'::text[]) AS room_numbers,
        v.block,v.seats,v.sections_at_time,v.used_together
 FROM lab_venues v LEFT JOIN lab_venue_rooms vr ON vr.venue_id=v.id
 LEFT JOIN classrooms c ON c.id=vr.classroom_id
 GROUP BY v.id;

ALTER TABLE lab_course_rooms ADD COLUMN IF NOT EXISTS section_pool_overrides jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE lab_course_rooms DROP CONSTRAINT IF EXISTS lab_course_rooms_section_overrides_check;
ALTER TABLE lab_course_rooms ADD CONSTRAINT lab_course_rooms_section_overrides_check
 CHECK(jsonb_typeof(section_pool_overrides)='object');

-- section_home_rooms already stores a default classroom per academic section.
-- The view provides the step's requested name without duplicating data.
CREATE OR REPLACE VIEW section_classrooms AS
 SELECT department_id,program,academic_year,year_number AS year_of_study,
        section_name,room_id AS classroom_id,batch_size
 FROM section_home_rooms;

CREATE TABLE IF NOT EXISTS special_periods (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 program text NOT NULL DEFAULT 'B.Tech',
 academic_year text NOT NULL,
 year_of_study integer NOT NULL CHECK(year_of_study BETWEEN 1 AND 4),
 semester integer NOT NULL CHECK(semester BETWEEN 1 AND 8),
 section_names text[] NOT NULL DEFAULT '{}',
 name text NOT NULL,
 periods_per_week integer NOT NULL CHECK(periods_per_week BETWEEN 0 AND 36),
 teacher_mode text NOT NULL DEFAULT 'none' CHECK(teacher_mode IN ('none','class_counsellor','hod_sheet')),
 teacher_id uuid REFERENCES faculty(id) ON DELETE SET NULL,
 placement jsonb NOT NULL DEFAULT '{"kind":"any"}'::jsonb CHECK(jsonb_typeof(placement)='object'),
 same_time_for_all_sections boolean NOT NULL DEFAULT false,
 mode text NOT NULL DEFAULT 'strict' CHECK(mode IN ('strict','preferred','ignored')),
 counts_toward_total boolean NOT NULL DEFAULT true,
 source text NOT NULL DEFAULT 'coordinator' CHECK(source IN ('system','coordinator','hod')),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(department_id,program,academic_year,year_of_study,semester,name)
);
CREATE INDEX IF NOT EXISTS special_periods_context ON special_periods(department_id,academic_year,year_of_study,semester);

CREATE TABLE IF NOT EXISTS room_assignments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 schedule_version_id uuid NOT NULL REFERENCES timetable_schedule_versions(id) ON DELETE CASCADE,
 event_id uuid REFERENCES timetable_schedule_events(id) ON DELETE CASCADE,
 academic_section_id uuid REFERENCES academic_sections(id) ON DELETE CASCADE,
 classroom_id uuid NOT NULL REFERENCES classrooms(id) ON DELETE RESTRICT,
 assignment_kind text NOT NULL CHECK(assignment_kind IN ('lab_block','section_classroom')),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','confirmed','published','conflict')),
 assigned_by uuid REFERENCES users(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((assignment_kind='lab_block' AND event_id IS NOT NULL) OR
       (assignment_kind='section_classroom' AND academic_section_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS room_assignments_version ON room_assignments(schedule_version_id,status);
CREATE UNIQUE INDEX IF NOT EXISTS room_assignments_event_room ON room_assignments(event_id) WHERE event_id IS NOT NULL;

-- Drafts and runs already live in the versioned schedule and run tables.
-- Keep the requested draft name as a compatibility view, preserving the
-- publication lifecycle used by faculty, student, HOD and attendance readers.
CREATE OR REPLACE VIEW timetable_drafts AS
 SELECT id,department_id,academic_year,semester_number,
        status,created_by,created_at,updated_at
 FROM timetable_schedule_versions WHERE status IN ('draft','out_of_date');

INSERT INTO timetable_rule_definitions
 (code,title,description,scope_type,default_mode,can_ignore,params_schema,default_weight,evaluator_key)
VALUES
 ('required_slot','Required slot','Require a teacher class on specified days and periods.','teacher','strict',true,'{"type":"object","properties":{"day":{"type":"integer","minimum":1,"maximum":6},"period":{"type":"integer","minimum":1,"maximum":7}},"required":["day","period"]}',0,'required_slot'),
 ('library_once','Library once per week','Place the configured library period for every section.','section','strict',true,'{"type":"object","properties":{"periods_per_week":{"type":"integer","minimum":0,"maximum":1}},"required":["periods_per_week"]}',0,'library_once'),
 ('ii_year_pehv_last_slot','Year II PEHV last slot','Place Year II PEHV in the final daily period.','subject','strict',true,'{"type":"object","properties":{"period":{"type":"integer","minimum":1,"maximum":7}},"required":["period"]}',0,'ii_year_pehv_last_slot'),
 ('special_period_placement','Special period placement','Place a configured special period within its day and time limits.','section','strict',true,'{"type":"object"}',0,'special_period_placement')
ON CONFLICT(code) DO UPDATE SET title=excluded.title,description=excluded.description,
 scope_type=excluded.scope_type,default_mode=excluded.default_mode,can_ignore=excluded.can_ignore,
 params_schema=excluded.params_schema,default_weight=excluded.default_weight,evaluator_key=excluded.evaluator_key;

-- Each enabled rule has a seeded data row. Always rules are immutable system
-- defaults; editable rules are coordinator-owned instances scoped by semester
-- and stable teacher/section ids. Missing teacher master matches are reported.
CREATE TABLE IF NOT EXISTS timetable_rule_seed_issues (
 id bigserial PRIMARY KEY,
 department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 academic_year text NOT NULL,
 year_of_study integer NOT NULL,
 semester integer NOT NULL,
 lookup_name text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(department_id,academic_year,year_of_study,semester,lookup_name)
);
INSERT INTO timetable_rules(scope_type,rule_code,params,mode,weight,source,status,note)
SELECT 'always',d.code,CASE d.code WHEN 'lab_continuous' THEN '{"length":3,"never_across_lunch":true}'::jsonb ELSE '{}'::jsonb END,
 'strict',0,'system','active','Step 2 default: hard timetable invariant.'
FROM timetable_rule_definitions d
WHERE d.code IN ('no_teacher_clash','no_room_clash','weekly_periods_match','lab_continuous','cross_year_busy')
 AND NOT EXISTS(SELECT 1 FROM timetable_rules r WHERE r.scope_type='always' AND r.rule_code=d.code AND r.source='system');
INSERT INTO timetable_rules(scope_type,rule_code,params,mode,weight,source,status,note)
SELECT 'college',d.code,CASE d.code WHEN 'lab_start_slots' THEN '{"starts":[1,5]}'::jsonb ELSE '{"max":1}'::jsonb END,
 'strict',0,'system','active','Step 2 default: shared college resource rule.'
FROM timetable_rule_definitions d WHERE d.code IN ('lab_start_slots','max_sections_in_labs')
 AND NOT EXISTS(SELECT 1 FROM timetable_rules r WHERE r.scope_type='college' AND r.rule_code=d.code AND r.source='system');

WITH contexts AS (
 SELECT DISTINCT d.id department_id,a.program,a.academic_year,a.year_number,a.semester_number
 FROM departments d JOIN timetable_active_semesters a ON a.department_id=d.id
 WHERE d.name ILIKE '%computer science%' AND d.name NOT ILIKE '%cyber%' AND d.name NOT ILIKE '%artificial%'
  AND ((a.year_number=2 AND a.semester_number=4) OR (a.year_number=3 AND a.semester_number=6))
), teacher_caps(full_name,max_theory,max_lab,max_total) AS (VALUES
 ('Mrs. B. Devi',1,2,3),('R. Neelima',0,0,1),('Mrs. KVS Mounica',1,1,2),
 ('Mrs. M. Aswini',1,1,2),('Ms. R. Archana',1,1,2),('Hari Krishna',0,0,2),
 ('Ms. D. Brundavathi',1,2,3),('V.S. Shiva Ranjini',0,0,2),
 ('Mrs. YAV Lakshmi Prasanna',1,2,3),('Mrs. Gowtami Annapurna',1,1,2),
 ('Mrs. K. Sirisha',1,2,3),('Mrs. K. Suneetha',1,1,2),('Dr. P. Muralidhar',0,0,1),
 ('VSSVDP',0,0,2),('Mrs. V. Sai Swathi Priya',1,2,3),('Dr. BLV. Vinay Kumar',4,4,4),
 ('Dr. Indu',0,0,1),('Dr. V. Lakshman Rao',0,0,1),('K. Valli Krishnaveni',0,0,1),('Dr. G. Sankara Rao',0,0,1)
), resolved_caps AS (
 SELECT t.full_name,t.max_theory,t.max_lab,t.max_total,f.id teacher_id
 FROM teacher_caps t,faculty f,users u
 WHERE f.active AND u.id=f.user_id AND
  regexp_replace(regexp_replace(lower(u.full_name),'^(dr|mr|mrs|ms|miss|prof|professor)[.[:space:]]+','','i'),'[^[:alnum:]]+','','g')=
   regexp_replace(regexp_replace(lower(t.full_name),'^(dr|mr|mrs|ms|miss|prof|professor)[.[:space:]]+','','i'),'[^[:alnum:]]+','','g')
)
INSERT INTO timetable_rule_seed_issues(department_id,academic_year,year_of_study,semester,lookup_name)
SELECT c.department_id,c.academic_year,c.year_number,c.semester_number,t.full_name
FROM contexts c CROSS JOIN teacher_caps t
WHERE NOT EXISTS(SELECT 1 FROM resolved_caps x WHERE x.full_name=t.full_name)
ON CONFLICT DO NOTHING;

WITH contexts AS (
 SELECT DISTINCT d.id department_id,a.program,a.academic_year,a.year_number,a.semester_number
 FROM departments d JOIN timetable_active_semesters a ON a.department_id=d.id
 WHERE d.name ILIKE '%computer science%' AND d.name NOT ILIKE '%cyber%' AND d.name NOT ILIKE '%artificial%'
  AND ((a.year_number=2 AND a.semester_number=4) OR (a.year_number=3 AND a.semester_number=6))
), teacher_caps(full_name,max_theory,max_lab,max_total) AS (VALUES
 ('Mrs. B. Devi',1,2,3),('R. Neelima',0,0,1),('Mrs. KVS Mounica',1,1,2),('Mrs. M. Aswini',1,1,2),
 ('Ms. R. Archana',1,1,2),('Hari Krishna',0,0,2),('Ms. D. Brundavathi',1,2,3),
 ('V.S. Shiva Ranjini',0,0,2),('Mrs. YAV Lakshmi Prasanna',1,2,3),('Mrs. Gowtami Annapurna',1,1,2),
 ('Mrs. K. Sirisha',1,2,3),('Mrs. K. Suneetha',1,1,2),('Dr. P. Muralidhar',0,0,1),('VSSVDP',0,0,2),
 ('Mrs. V. Sai Swathi Priya',1,2,3),('Dr. BLV. Vinay Kumar',4,4,4),('Dr. Indu',0,0,1),
 ('Dr. V. Lakshman Rao',0,0,1),('K. Valli Krishnaveni',0,0,1),('Dr. G. Sankara Rao',0,0,1)
), resolved AS (
 SELECT t.*,f.id teacher_id FROM teacher_caps t,faculty f,users u
 WHERE f.active AND u.id=f.user_id AND
  regexp_replace(regexp_replace(lower(u.full_name),'^(dr|mr|mrs|ms|miss|prof|professor)[.[:space:]]+','','i'),'[^[:alnum:]]+','','g')=
   regexp_replace(regexp_replace(lower(t.full_name),'^(dr|mr|mrs|ms|miss|prof|professor)[.[:space:]]+','','i'),'[^[:alnum:]]+','','g')
)
INSERT INTO timetable_rules(department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note)
SELECT c.department_id,c.program,c.academic_year,c.year_number,c.semester_number,'teacher',f.teacher_id,'first_hour_caps',
 jsonb_build_object('max_theory',f.max_theory,'max_lab',f.max_lab,'max_total',f.max_total),'strict',0,'coordinator','active','Seeded from Step 2 first-hour rule C.'
FROM contexts c CROSS JOIN resolved f
WHERE NOT EXISTS(SELECT 1 FROM timetable_rules r WHERE r.department_id=c.department_id AND r.academic_year=c.academic_year
 AND r.year_of_study=c.year_number AND r.semester=c.semester_number AND r.scope_ref=f.teacher_id AND r.rule_code='first_hour_caps'
 AND r.note LIKE 'Seeded from Step 2%');

WITH contexts AS (
 SELECT DISTINCT d.id department_id,a.program,a.academic_year,a.year_number,a.semester_number
 FROM departments d JOIN timetable_active_semesters a ON a.department_id=d.id
 WHERE d.name ILIKE '%computer science%' AND d.name NOT ILIKE '%cyber%' AND d.name NOT ILIKE '%artificial%'
  AND ((a.year_number=2 AND a.semester_number=4) OR (a.year_number=3 AND a.semester_number=6))
), targets(full_name,code,params,mode,weight) AS (VALUES
 ('Mrs. A. Abhilasha','availability_window','{"days":[2,3,4,5],"not_periods":[1]}'::jsonb,'strict',0),
 ('Mrs. A. Abhilasha','no_back_to_back','{"days_allowed":1}'::jsonb,'preferred',80),
 ('Dr. G. Sankara Rao','required_slot','{"day":3,"period":1}'::jsonb,'strict',0),
 ('K. Valli Krishnaveni','required_slot','{"day":3,"period":3}'::jsonb,'strict',0),
 ('K. Valli Krishnaveni','required_slot','{"day":4,"period":3}'::jsonb,'strict',0),
 ('K. Valli Krishnaveni','avoid_slot','{"day":3,"period":1}'::jsonb,'strict',0),
 ('K. Valli Krishnaveni','avoid_slot','{"day":3,"period":2}'::jsonb,'strict',0),
 ('K. Valli Krishnaveni','avoid_slot','{"day":4,"period":1}'::jsonb,'strict',0),
 ('K. Valli Krishnaveni','avoid_slot','{"day":4,"period":2}'::jsonb,'strict',0),
 ('Dr. C.H. Nookaraju','avoid_slot','{"day":4,"period":7,"subject_code":"IPR"}'::jsonb,'strict',0),
 ('Dr. BLV. Vinay Kumar','finish_by','{"last_period":5,"extended_days":1,"extended_to":6}'::jsonb,'strict',0),
 ('Prof. M. Sashi','availability_window','{"days":[3,4],"allow_forced_ml_pair":true}'::jsonb,'strict',0),
 ('Prof. M. Sashi','no_back_to_back','{"days_allowed":0,"allow_forced_ml_pair":true}'::jsonb,'preferred',80),
 ('Dr. Indu','elective_then_lab_forbidden','{"teacher_ids":[]}'::jsonb,'strict',0),
 ('Mrs. KVS Mounica','elective_then_lab_forbidden','{"teacher_ids":[]}'::jsonb,'strict',0),
 ('Ms. Y. Sowmya','elective_then_lab_forbidden','{"teacher_ids":[]}'::jsonb,'strict',0)
), resolved AS (
 SELECT t.*,f.id teacher_id FROM targets t,faculty f,users u
 WHERE f.active AND u.id=f.user_id AND
  regexp_replace(regexp_replace(lower(u.full_name),'^(dr|mr|mrs|ms|miss|prof|professor)[.[:space:]]+','','i'),'[^[:alnum:]]+','','g')=
   regexp_replace(regexp_replace(lower(t.full_name),'^(dr|mr|mrs|ms|miss|prof|professor)[.[:space:]]+','','i'),'[^[:alnum:]]+','','g')
)
INSERT INTO timetable_rules(department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note)
SELECT c.department_id,c.program,c.academic_year,c.year_number,c.semester_number,'teacher',f.teacher_id,f.code,
 CASE WHEN f.code='elective_then_lab_forbidden' THEN jsonb_build_object('teacher_ids',jsonb_build_array(f.teacher_id::text)) ELSE f.params END,
 f.mode,f.weight,'coordinator','active','Seeded from Step 2 teacher rules D and E.'
FROM contexts c CROSS JOIN resolved f
WHERE NOT EXISTS(SELECT 1 FROM timetable_rules r WHERE r.department_id=c.department_id AND r.academic_year=c.academic_year
 AND r.year_of_study=c.year_number AND r.semester=c.semester_number AND r.scope_ref=f.teacher_id AND r.rule_code=f.code
 AND r.params=f.params AND r.note LIKE 'Seeded from Step 2%');

-- Seed special-period defaults for CSE years II and III wherever an academic
-- year exists in the assignment-sheet or active-semester configuration.
WITH cse AS (
 SELECT DISTINCT d.id department_id,ctx.academic_year
 FROM departments d
 CROSS JOIN LATERAL (
   SELECT academic_year FROM coordinator_assignment_sheets WHERE department_id=d.id
   UNION SELECT academic_year FROM timetable_active_semesters WHERE department_id=d.id
 ) ctx
 WHERE d.name ILIKE '%computer science%' AND d.name NOT ILIKE '%cyber%' AND d.name NOT ILIKE '%artificial%'
)
INSERT INTO special_periods(department_id,program,academic_year,year_of_study,semester,name,section_names,
 periods_per_week,teacher_mode,placement,same_time_for_all_sections,mode,counts_toward_total,source)
SELECT c.department_id,'B.Tech',c.academic_year,v.year_no,v.semester_no,v.name,'{}',v.periods,v.teacher_mode,v.placement,
 v.same_time,v.mode,true,'system'
FROM cse c CROSS JOIN (VALUES
 (2,4,'Library',1,'none','{"kind":"not_first_hour"}'::jsonb,false,'strict'),
 (2,4,'Counselling',1,'class_counsellor','{"kind":"last_period","period":7}'::jsonb,false,'preferred'),
 (2,4,'Social Activities',2,'hod_sheet','{"kind":"not_first_hour"}'::jsonb,false,'strict'),
 (2,4,'PEHV',2,'hod_sheet','{"kind":"only_period","period":7}'::jsonb,false,'strict'),
  (3,6,'Library',1,'none','{"kind":"not_first_hour"}'::jsonb,false,'strict')
) AS v(year_no,semester_no,name,periods,teacher_mode,placement,same_time,mode)
ON CONFLICT(department_id,program,academic_year,year_of_study,semester,name) DO NOTHING;

-- Idempotent setup for the reference lab pairs. The venue rows and room
-- membership remain canonical; course settings are only backfilled where the
-- old setup has a matching course and venue.
INSERT INTO lab_venues(venue_name,year_numbers,subject_codes,active) VALUES
 ('CSLAB1 + CSLAB2',ARRAY[2,3],ARRAY[]::text[],true),
 ('CSLAB3 + CSLAB4',ARRAY[2,3],ARRAY[]::text[],true),
 ('Projects Lab',ARRAY[2,3],ARRAY[]::text[],true)
ON CONFLICT(venue_name) DO NOTHING;

CREATE TABLE IF NOT EXISTS timetable_rule_v2_lab_course_rooms_backup (
 course_id uuid PRIMARY KEY,
 existed boolean NOT NULL,
 main_pool_id uuid,
 alternate_pool_id uuid,
 alternate_max_sections integer,
 locked boolean,
 section_pool_overrides jsonb,
 updated_at timestamptz
);
INSERT INTO timetable_rule_v2_lab_course_rooms_backup(course_id,existed,main_pool_id,alternate_pool_id,
 alternate_max_sections,locked,section_pool_overrides,updated_at)
SELECT course_id,true,main_pool_id,alternate_pool_id,alternate_max_sections,locked,section_pool_overrides,updated_at
FROM lab_course_rooms WHERE updated_by IS NULL ON CONFLICT(course_id) DO NOTHING;
INSERT INTO timetable_rule_v2_lab_course_rooms_backup(course_id,existed)
SELECT lc.id,false FROM lab_courses lc JOIN departments dep ON dep.id=lc.department_id
WHERE dep.name ILIKE '%computer science%' AND dep.name NOT ILIKE '%cyber%' AND dep.name NOT ILIKE '%artificial%'
 AND ((lc.year_number=3 AND (lc.course_code ILIKE '%CNS%' OR lc.course_code ILIKE '%OOSE%' OR lc.course_code ILIKE '%ML%'))
  OR (lc.year_number=2 AND (lc.course_code ILIKE '%ALGORITHM%' OR lc.course_code ILIKE '%DBMS%' OR lc.course_code ILIKE '%MERN%'
   OR lc.course_code ILIKE '%OOP%JAVA%' OR lc.course_code ILIKE '%ETHICAL%HACK%' OR lc.course_code ILIKE '%NETWORK%')))
 AND NOT EXISTS(SELECT 1 FROM lab_course_rooms x WHERE x.course_id=lc.id)
ON CONFLICT(course_id) DO NOTHING;

-- Apply the reference room-pool choices to lab courses already present in the
-- HOD/lab setup. Coordinator-edited mappings (updated_by set) are preserved.
WITH pool_names AS (
 SELECT id,venue_name FROM lab_venues WHERE venue_name IN ('CSLAB1 + CSLAB2','CSLAB3 + CSLAB4','Projects Lab')
), reference AS (
 SELECT lc.id course_id,lc.year_number,lc.semester_number,lc.course_code,lc.custom_course_name,
  lc.sections,lc.updated_by,lc.department_id,lc.program,lc.academic_year,
  CASE
   WHEN lc.year_number=3 AND (lc.course_code ILIKE '%CNS%' OR coalesce(lc.custom_course_name,'') ILIKE '%CNS%') THEN 'CSLAB1 + CSLAB2'
   WHEN lc.year_number=3 AND (lc.course_code ILIKE '%OOSE%' OR coalesce(lc.custom_course_name,'') ILIKE '%OOSE%') THEN 'CSLAB1 + CSLAB2'
   WHEN lc.year_number=3 AND (lc.course_code ILIKE '%ML%' OR coalesce(lc.custom_course_name,'') ILIKE '%ML%') THEN 'CSLAB3 + CSLAB4'
   WHEN lc.year_number=2 AND (lc.course_code ILIKE '%ALGORITHM%' OR coalesce(lc.custom_course_name,'') ILIKE '%ALGORITHM%') THEN 'CSLAB1 + CSLAB2'
   WHEN lc.year_number=2 AND (lc.course_code ILIKE '%DBMS%' OR coalesce(lc.custom_course_name,'') ILIKE '%DBMS%') THEN 'CSLAB3 + CSLAB4'
   WHEN lc.year_number=2 AND (lc.course_code ILIKE '%MERN%' OR coalesce(lc.custom_course_name,'') ILIKE '%MERN%') THEN 'Projects Lab'
   WHEN lc.year_number=2 AND ((lc.course_code ILIKE '%OOP%JAVA%' OR coalesce(lc.custom_course_name,'') ILIKE '%OOP%JAVA%')) THEN 'Projects Lab'
   WHEN lc.year_number=2 AND ((lc.course_code ILIKE '%ETHICAL%HACK%' OR lc.course_code ILIKE '%NETWORK%') OR
      (coalesce(lc.custom_course_name,'') ILIKE '%ETHICAL%HACK%' OR coalesce(lc.custom_course_name,'') ILIKE '%NETWORK%')) THEN 'CSLAB1 + CSLAB2'
  END main_name
 FROM lab_courses lc JOIN departments dep ON dep.id=lc.department_id
 WHERE dep.name ILIKE '%computer science%' AND dep.name NOT ILIKE '%cyber%' AND dep.name NOT ILIKE '%artificial%'
)
INSERT INTO lab_course_rooms(course_id,department_id,program,academic_year,year_of_study,semester,course_code,main_pool_id,
 alternate_pool_id,alternate_max_sections,locked,section_pool_overrides)
SELECT r.course_id,r.department_id,r.program,r.academic_year,r.year_number,r.semester_number,r.course_code,main.id,
 CASE WHEN r.year_number=2 AND (r.course_code ILIKE '%ALGORITHM%' OR coalesce(r.custom_course_name,'') ILIKE '%ALGORITHM%') THEN alt.id
      WHEN r.year_number=2 AND (r.course_code ILIKE '%DBMS%' OR coalesce(r.custom_course_name,'') ILIKE '%DBMS%') THEN projects.id END,
 CASE WHEN r.year_number=2 AND (r.course_code ILIKE '%DBMS%' OR coalesce(r.custom_course_name,'') ILIKE '%DBMS%') THEN 2 END,
 false,
 CASE WHEN r.year_number=3 AND (r.course_code ILIKE '%OOSE%' OR coalesce(r.custom_course_name,'') ILIKE '%OOSE%')
      THEN jsonb_build_object('C',alt.id::text,'D',alt.id::text) ELSE '{}'::jsonb END
FROM reference r JOIN pool_names main ON main.venue_name=r.main_name
LEFT JOIN pool_names alt ON alt.venue_name='CSLAB3 + CSLAB4'
LEFT JOIN pool_names projects ON projects.venue_name='Projects Lab'
WHERE r.main_name IS NOT NULL
ON CONFLICT(course_id) DO UPDATE SET main_pool_id=excluded.main_pool_id,
 alternate_pool_id=excluded.alternate_pool_id,alternate_max_sections=excluded.alternate_max_sections,
 locked=excluded.locked,section_pool_overrides=excluded.section_pool_overrides,updated_at=now()
WHERE lab_course_rooms.updated_by IS NULL AND lab_course_rooms.locked=true;

