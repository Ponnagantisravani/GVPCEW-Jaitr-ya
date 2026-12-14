-- Seed baseline college-wide timetable rules idempotently if absent.
-- Coordinators can switch each rule between Strict, Preferred, and Ignored or adjust parameters.
INSERT INTO timetable_rules (department_id, program, academic_year, year_of_study, semester, scope_type, scope_ref, rule_code, params, mode, weight, source, status, note)
SELECT NULL, NULL, NULL, NULL, NULL, 'college', NULL, 'lab_start_slots', '{"starts":["8:40","12:00"]}'::jsonb, 'strict', 0, 'coordinator', 'active', 'Keeps 3-hour labs inside a half-day.'
WHERE NOT EXISTS (SELECT 1 FROM timetable_rules WHERE scope_type='college' AND department_id IS NULL AND rule_code='lab_start_slots');

INSERT INTO timetable_rules (department_id, program, academic_year, year_of_study, semester, scope_type, scope_ref, rule_code, params, mode, weight, source, status, note)
SELECT NULL, NULL, NULL, NULL, NULL, 'college', NULL, 'free_period_after_lab', '{"periods":1}'::jsonb, 'preferred', 5, 'coordinator', 'active', 'A recovery period after lab teaching.'
WHERE NOT EXISTS (SELECT 1 FROM timetable_rules WHERE scope_type='college' AND department_id IS NULL AND rule_code='free_period_after_lab');

INSERT INTO timetable_rules (department_id, program, academic_year, year_of_study, semester, scope_type, scope_ref, rule_code, params, mode, weight, source, status, note)
SELECT NULL, NULL, NULL, NULL, NULL, 'college', NULL, 'max_periods_per_day', '{"max":5}'::jsonb, 'strict', 0, 'coordinator', 'active', 'Keeps one teacher from being overloaded.'
WHERE NOT EXISTS (SELECT 1 FROM timetable_rules WHERE scope_type='college' AND department_id IS NULL AND rule_code='max_periods_per_day');

INSERT INTO timetable_rules (department_id, program, academic_year, year_of_study, semester, scope_type, scope_ref, rule_code, params, mode, weight, source, status, note)
SELECT NULL, NULL, NULL, NULL, NULL, 'college', NULL, 'max_sections_in_labs', '{"max":3}'::jsonb, 'strict', 0, 'coordinator', 'active', 'Limits concurrent sections using lab venues.'
WHERE NOT EXISTS (SELECT 1 FROM timetable_rules WHERE scope_type='college' AND department_id IS NULL AND rule_code='max_sections_in_labs');
