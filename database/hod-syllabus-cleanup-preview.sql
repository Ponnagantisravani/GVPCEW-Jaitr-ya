WITH ranked AS (
 SELECT s.*,row_number() OVER(PARTITION BY batch,program,regulation,department_id
  ORDER BY created_at DESC,id DESC) AS position FROM syllabus_structures s
)
SELECT id,batch,program,regulation,department_id,created_at,
 (SELECT count(*) FROM semester_subjects ss WHERE ss.structure_id=ranked.id) AS subjects
FROM ranked WHERE position>1 ORDER BY batch,program,created_at;
