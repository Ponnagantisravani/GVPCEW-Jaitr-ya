ALTER TABLE faculty ADD COLUMN IF NOT EXISTS needs_review boolean NOT NULL DEFAULT false;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS normalized_name text;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS teacher_type text NOT NULL DEFAULT 'Regular';
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS designation text;
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;

UPDATE faculty f SET normalized_name = regexp_replace(
  regexp_replace(lower(u.full_name), '^(dr|mr|mrs|ms|miss|prof|professor)[.[:space:]]+', '', 'i'),
  '[^[:alnum:]]+', '', 'g')
FROM users u WHERE u.id=f.user_id;

CREATE INDEX IF NOT EXISTS faculty_normalized_name_lookup ON faculty(department_id, normalized_name);
