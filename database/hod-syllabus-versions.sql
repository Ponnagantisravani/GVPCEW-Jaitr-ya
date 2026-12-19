-- Semesters are represented by semester_subjects.year/semester, not a separate table.
-- Preserve legacy numeric versions on deployments using the older column name.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
  AND table_name='syllabus_structures' AND column_name='version_number')
 AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
  AND table_name='syllabus_structures' AND column_name='version') THEN
  ALTER TABLE syllabus_structures RENAME COLUMN version TO version_number;
 END IF;
END $$;
ALTER TABLE syllabus_structures ADD COLUMN IF NOT EXISTS version_number integer;
WITH numbered AS (
 SELECT id,coalesce((SELECT max(old.version_number) FROM syllabus_structures old
  WHERE old.department_id=s.department_id AND old.batch=s.batch
   AND old.program=s.program AND old.regulation=s.regulation),0)
  +row_number() OVER (PARTITION BY department_id,batch,program,regulation ORDER BY created_at,id) AS n
 FROM syllabus_structures s WHERE version_number IS NULL
)
UPDATE syllabus_structures s SET version_number=numbered.n FROM numbered WHERE s.id=numbered.id;
ALTER TABLE syllabus_structures ALTER COLUMN version_number SET NOT NULL;
ALTER TABLE syllabus_structures ALTER COLUMN version_number SET DEFAULT 1;

-- Remove legacy upload-combination uniqueness; retain version uniqueness.
DO $$ DECLARE item record; BEGIN
 FOR item IN
  SELECT c.conname FROM pg_constraint c
  WHERE c.conrelid='syllabus_structures'::regclass AND c.contype='u'
   AND (SELECT array_agg(a.attname::text) FROM unnest(c.conkey) k
    JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k)
    <@ ARRAY['department_id','batch','program','regulation']::text[]
   AND (SELECT array_agg(a.attname::text) FROM unnest(c.conkey) k
    JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k)
    @> ARRAY['batch','program']::text[]
 LOOP EXECUTE format('ALTER TABLE syllabus_structures DROP CONSTRAINT %I',item.conname); END LOOP;
 FOR item IN
  SELECT i.indexrelid::regclass index_name FROM pg_index i
  WHERE i.indrelid='syllabus_structures'::regclass AND i.indisunique AND NOT i.indisprimary
   AND NOT EXISTS(SELECT 1 FROM pg_constraint c WHERE c.conindid=i.indexrelid)
   AND (SELECT array_agg(a.attname::text) FROM unnest(i.indkey) k
    JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k)
    <@ ARRAY['department_id','batch','program','regulation']::text[]
   AND (SELECT array_agg(a.attname::text) FROM unnest(i.indkey) k
    JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k)
    @> ARRAY['batch','program']::text[]
 LOOP EXECUTE format('DROP INDEX %s',item.index_name); END LOOP;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS syllabus_structures_version
 ON syllabus_structures(department_id,batch,program,regulation,version_number);
CREATE INDEX IF NOT EXISTS syllabus_structures_batch_program_regulation
 ON syllabus_structures(batch,program,regulation);
CREATE INDEX IF NOT EXISTS semester_subjects_structure_id ON semester_subjects(structure_id);
CREATE INDEX IF NOT EXISTS preference_sheets_structure_id ON preference_sheets(structure_id);
CREATE INDEX IF NOT EXISTS subject_assignments_semester_subject ON subject_assignments(semester_subject_id);
CREATE INDEX IF NOT EXISTS assignment_history_semester_subject ON assignment_history(semester_subject_id);

-- Only owned semester subjects cascade. Usage references stay RESTRICT.
DO $$ DECLARE item record; BEGIN
 FOR item IN SELECT c.conname FROM pg_constraint c
  WHERE c.conrelid='semester_subjects'::regclass AND c.contype='f'
   AND c.confrelid='syllabus_structures'::regclass
 LOOP EXECUTE format('ALTER TABLE semester_subjects DROP CONSTRAINT %I',item.conname); END LOOP;
END $$;
ALTER TABLE semester_subjects ADD CONSTRAINT semester_subjects_structure_id_fkey
 FOREIGN KEY(structure_id) REFERENCES syllabus_structures(id) ON DELETE CASCADE;
