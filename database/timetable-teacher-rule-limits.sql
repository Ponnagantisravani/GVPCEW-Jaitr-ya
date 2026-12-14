ALTER TABLE teacher_availability
  ADD COLUMN IF NOT EXISTS first_period_limit integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_periods_per_week integer NOT NULL DEFAULT 30;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'teacher_availability_first_period_limit_check'
      AND conrelid = 'teacher_availability'::regclass
  ) THEN
    ALTER TABLE teacher_availability
      ADD CONSTRAINT teacher_availability_first_period_limit_check
      CHECK (first_period_limit BETWEEN 0 AND 6);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'teacher_availability_max_periods_per_week_check'
      AND conrelid = 'teacher_availability'::regclass
  ) THEN
    ALTER TABLE teacher_availability
      ADD CONSTRAINT teacher_availability_max_periods_per_week_check
      CHECK (max_periods_per_week BETWEEN 1 AND 42);
  END IF;
END $$;
