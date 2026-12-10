-- Let HOD subject assignments work directly from a confirmed syllabus structure.
-- Preference sheets remain optional and keep their existing assignment flow.
alter table subject_assignments alter column sheet_id drop not null;

create unique index if not exists subject_assignments_direct_unique
 on subject_assignments(semester_subject_id,section)
 where sheet_id is null;
