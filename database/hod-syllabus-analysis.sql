ALTER TABLE syllabus_structures
  ADD COLUMN IF NOT EXISTS elective_catalog jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE syllabus_structures
  ADD COLUMN IF NOT EXISTS split_report jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE syllabus_structures
  ADD COLUMN IF NOT EXISTS detected_department text;
