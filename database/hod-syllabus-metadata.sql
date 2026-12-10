-- Persist the syllabus batch and the detailed metadata shown in the HOD review.
ALTER TABLE syllabus_structures
  ADD COLUMN IF NOT EXISTS batch text NOT NULL DEFAULT '2024-2028';
ALTER TABLE semester_subjects
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'PC';
ALTER TABLE semester_subjects
  ADD COLUMN IF NOT EXISTS ltpc text NOT NULL DEFAULT '3-0-0-3';
