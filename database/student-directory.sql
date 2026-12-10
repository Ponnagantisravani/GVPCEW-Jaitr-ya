ALTER TABLE students ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE students ADD COLUMN IF NOT EXISTS full_name text;
ALTER TABLE students ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
ALTER TABLE students ADD COLUMN IF NOT EXISTS section_label text;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='students'::regclass AND conname='students_user_id_fkey' AND confdeltype='c'
  ) THEN
    ALTER TABLE students DROP CONSTRAINT students_user_id_fkey;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='students'::regclass AND conname='students_user_id_fkey'
  ) THEN
    ALTER TABLE students ADD CONSTRAINT students_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;
  END IF;
END $$;

UPDATE students s SET full_name=u.full_name
FROM users u WHERE u.id=s.user_id AND s.full_name IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS students_roll_number_normalized_unique
  ON students (upper(btrim(roll_number)));
CREATE INDEX IF NOT EXISTS students_section_active_year
  ON students (department_id,academic_section_id,active);
