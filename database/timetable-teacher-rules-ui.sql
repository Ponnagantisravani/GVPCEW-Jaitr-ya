ALTER TABLE teacher_availability
  ADD COLUMN IF NOT EXISTS availability_rule_mode text NOT NULL DEFAULT 'strict';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'teacher_availability_rule_mode_check'
      AND conrelid = 'teacher_availability'::regclass
  ) THEN
    ALTER TABLE teacher_availability
      ADD CONSTRAINT teacher_availability_rule_mode_check
      CHECK (availability_rule_mode IN ('strict','preferred'));
  END IF;
END $$;

-- Every active year and semester receives the same default Library activity.
-- Existing coordinator edits are preserved because this only inserts missing rows.
INSERT INTO special_periods(
  department_id,program,academic_year,year_of_study,semester,name,
  periods_per_week,teacher_mode,placement,same_time_for_all_sections,mode,counts_toward_total,source
)
SELECT active.department_id,active.program,active.academic_year,active.year_number,active.semester_number,
       'Library',1,'none','{"kind":"not_first_hour"}'::jsonb,false,'strict',false,'coordinator'
FROM timetable_active_semesters active
WHERE NOT EXISTS (
  SELECT 1 FROM special_periods existing
  WHERE existing.department_id=active.department_id AND existing.program=active.program
    AND existing.academic_year=active.academic_year AND existing.year_of_study=active.year_number
    AND existing.semester=active.semester_number AND existing.name='Library'
)
ON CONFLICT DO NOTHING;

ALTER TABLE special_periods
  ADD COLUMN IF NOT EXISTS teacher_source text NOT NULL DEFAULT 'selected',
  ADD COLUMN IF NOT EXISTS placement_days integer[] NOT NULL DEFAULT '{}';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'special_periods_teacher_source_check'
      AND conrelid = 'special_periods'::regclass
  ) THEN
    ALTER TABLE special_periods
      ADD CONSTRAINT special_periods_teacher_source_check
      CHECK (teacher_source IN ('none','class_counsellor','hod_sheet','selected'));
  END IF;
END $$;
