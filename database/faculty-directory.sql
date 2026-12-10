-- Additive canonical faculty directory fields. Existing faculty UUIDs and
-- references are retained; login accounts become optional directory links.
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS full_name text;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS serial_no integer;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS short_form text;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS designation text;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS normalized_name text;
ALTER TABLE faculty ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE faculty ALTER COLUMN employee_code DROP NOT NULL;
ALTER TABLE faculty ALTER COLUMN designation DROP NOT NULL;
ALTER TABLE faculty ALTER COLUMN email DROP NOT NULL;

UPDATE faculty f SET full_name=coalesce(f.full_name,u.full_name),email=coalesce(f.email,u.email)
FROM users u WHERE u.id=f.user_id AND (f.full_name IS NULL OR f.email IS NULL);
UPDATE faculty SET normalized_name=regexp_replace(
 regexp_replace(lower(trim(full_name)),'^(dr|mr|mrs|ms|miss|prof|professor)[.[:space:]]+',''),
 '[^[:alnum:]]+','','g') WHERE normalized_name IS NULL AND full_name IS NOT NULL;
ALTER TABLE faculty ALTER COLUMN full_name SET NOT NULL;

DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM faculty WHERE short_form IS NOT NULL AND trim(short_form)<>'' GROUP BY lower(trim(short_form)) HAVING count(*)>1) THEN
  RAISE EXCEPTION 'Duplicate faculty short forms exist. Resolve them before running faculty-directory migration.';
 END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS faculty_short_form_unique_ci ON faculty(lower(trim(short_form))) WHERE short_form IS NOT NULL AND trim(short_form)<>'';
CREATE UNIQUE INDEX IF NOT EXISTS faculty_department_serial_unique ON faculty(department_id,serial_no) WHERE serial_no IS NOT NULL;
CREATE INDEX IF NOT EXISTS faculty_directory_department_active ON faculty(department_id,active,full_name);
