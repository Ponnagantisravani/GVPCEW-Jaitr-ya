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
