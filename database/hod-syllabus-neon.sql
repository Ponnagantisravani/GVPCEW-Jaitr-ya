-- GVPCEW HOD migration for Neon SQL Editor.
-- FIRST run hod-syllabus-cleanup-preview.sql and review the deletion list.
-- Select the Neon PROJECT and BRANCH whose Connect dialog supplies the pooled
-- endpoint used by the Render backend DATABASE_URL. A database name alone does
-- not identify a Neon branch. This project currently uses database neondb.
-- Run this entire file as one SQL Editor query; on an error run ROLLBACK.
BEGIN;
SET LOCAL lock_timeout='10s';
SET LOCAL statement_timeout='30s';
DO $$ BEGIN
 IF current_database()<>'neondb' THEN
  RAISE EXCEPTION 'Wrong database: select the intended Neon branch and neondb database before running.';
 END IF;
END $$;
-- Run preview first. Execute this and the schema migration in ONE transaction.
LOCK TABLE syllabus_structures IN ACCESS EXCLUSIVE MODE;
CREATE TEMP TABLE syllabus_cleanup_ids ON COMMIT DROP AS
 SELECT id FROM (SELECT id,row_number() OVER(PARTITION BY batch,program,regulation,department_id
  ORDER BY created_at DESC,id DESC) AS position FROM syllabus_structures) ranked WHERE position>1;
-- Never remove a duplicate that is already in use. FK restrictions also guard
-- assignment history and timetable references, rolling back the whole cleanup.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM syllabus_cleanup_ids c JOIN preference_sheets p ON p.structure_id=c.id)
 OR EXISTS(SELECT 1 FROM syllabus_cleanup_ids c JOIN hod_assignment_submissions s ON s.structure_id=c.id)
 OR EXISTS(SELECT 1 FROM syllabus_cleanup_ids c JOIN semester_subjects ss ON ss.structure_id=c.id
  JOIN subject_assignments a ON a.semester_subject_id=ss.id) THEN
  RAISE EXCEPTION 'Duplicate structures are already used. Review dependencies before cleanup.';
 END IF;
END $$;
CREATE TEMP TABLE syllabus_cleanup_documents ON COMMIT DROP AS
 SELECT document_id id FROM syllabus_structures WHERE id IN(SELECT id FROM syllabus_cleanup_ids)
 UNION SELECT syllabus_document_id FROM semester_subjects WHERE structure_id IN(SELECT id FROM syllabus_cleanup_ids);
DELETE FROM syllabus_structures WHERE id IN(SELECT id FROM syllabus_cleanup_ids);
DELETE FROM syllabi sy WHERE sy.id IN(SELECT id FROM syllabus_cleanup_documents)
 AND sy.status='draft'
 AND NOT EXISTS(SELECT 1 FROM syllabus_structures s WHERE s.document_id=sy.id)
 AND NOT EXISTS(SELECT 1 FROM semester_subjects ss WHERE ss.syllabus_document_id=sy.id);

-- Duplicate cleanup must finish before adding uniqueness. Do not use CASCADE
-- here: unexpected external dependencies should stop the migration for review.
ALTER TABLE syllabus_structures DROP COLUMN IF EXISTS version_number;
ALTER TABLE syllabus_structures DROP COLUMN IF EXISTS version;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='syllabus_structures'::regclass
  AND conname='syllabus_structures_one_per_batch') THEN
  ALTER TABLE syllabus_structures ADD CONSTRAINT syllabus_structures_one_per_batch
   UNIQUE(batch,program,regulation,department_id);
 END IF;
END $$;
-- The unique constraint supplies the four-column index.
CREATE INDEX IF NOT EXISTS semester_subjects_structure_id ON semester_subjects(structure_id);
-- Semesters live in semester_subjects, rather than a separate table.
DO $$ DECLARE item record; BEGIN
 FOR item IN SELECT conname FROM pg_constraint WHERE conrelid='semester_subjects'::regclass
  AND confrelid='syllabus_structures'::regclass AND contype='f'
 LOOP EXECUTE format('ALTER TABLE semester_subjects DROP CONSTRAINT %I',item.conname); END LOOP;
END $$;
ALTER TABLE semester_subjects ADD CONSTRAINT semester_subjects_structure_id_fkey
 FOREIGN KEY(structure_id) REFERENCES syllabus_structures(id) ON DELETE CASCADE;

COMMIT;
