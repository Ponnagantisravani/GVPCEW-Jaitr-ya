-- Test-only rollback companion for timetable-rules-v2.sql. Existing legacy
-- values remain in teacher_availability.availability; newly entered Step 2 data
-- in the added objects is removed by design.
DROP VIEW IF EXISTS timetable_drafts;
DROP VIEW IF EXISTS section_classrooms;
DROP VIEW IF EXISTS lab_pools;
DROP VIEW IF EXISTS rooms;
DELETE FROM timetable_rules WHERE note LIKE 'Step 2%' OR note LIKE 'Seeded from Step 2%';
DELETE FROM lab_course_rooms l USING timetable_rule_v2_lab_course_rooms_backup b
 WHERE b.course_id=l.course_id AND NOT b.existed;
UPDATE lab_course_rooms l SET main_pool_id=b.main_pool_id,alternate_pool_id=b.alternate_pool_id,
 alternate_max_sections=b.alternate_max_sections,locked=b.locked,section_pool_overrides=b.section_pool_overrides,updated_at=b.updated_at
FROM timetable_rule_v2_lab_course_rooms_backup b WHERE b.course_id=l.course_id AND b.existed;
DROP TABLE IF EXISTS timetable_rule_v2_lab_course_rooms_backup;
DROP TABLE IF EXISTS room_assignments;
DROP TABLE IF EXISTS special_periods;
DROP TABLE IF EXISTS timetable_rule_seed_issues;
DROP TABLE IF EXISTS teacher_availability_migration_report;
ALTER TABLE teacher_availability ALTER COLUMN day_period_matrix SET DEFAULT '{}'::jsonb;
DROP FUNCTION IF EXISTS timetable_availability_grid(jsonb);
ALTER TABLE lab_course_rooms DROP CONSTRAINT IF EXISTS lab_course_rooms_section_overrides_check;
ALTER TABLE lab_course_rooms DROP COLUMN IF EXISTS section_pool_overrides;
ALTER TABLE classrooms DROP CONSTRAINT IF EXISTS classrooms_seats_check;
ALTER TABLE classrooms DROP COLUMN IF EXISTS seats;
ALTER TABLE classrooms DROP COLUMN IF EXISTS block;
ALTER TABLE classrooms DROP COLUMN IF EXISTS room_number;
ALTER TABLE teacher_availability DROP CONSTRAINT IF EXISTS teacher_availability_matrix_check;
ALTER TABLE teacher_availability DROP CONSTRAINT IF EXISTS teacher_availability_mode_check;
ALTER TABLE teacher_availability DROP COLUMN IF EXISTS legacy_availability;
ALTER TABLE teacher_availability DROP COLUMN IF EXISTS day_period_matrix;
ALTER TABLE teacher_availability DROP COLUMN IF EXISTS availability_mode;
DELETE FROM timetable_rule_definitions WHERE code IN
 ('required_slot','library_once','ii_year_pehv_last_slot','special_period_placement');
CREATE VIEW rooms AS
 SELECT id,room_code AS name,room_type AS type,capacity,department_id,active,is_test
 FROM classrooms;
