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
