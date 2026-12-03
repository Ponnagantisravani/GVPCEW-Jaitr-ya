-- Published, cross-year resource reservations. Drafts never claim resources.
CREATE TABLE IF NOT EXISTS timetable_reservations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 source_type text NOT NULL CHECK (source_type IN ('schedule_event','manual_timetable','legacy_slot')),
 source_id uuid NOT NULL,
 source_group text NOT NULL DEFAULT '',
 batch text NOT NULL,
 year integer NOT NULL CHECK (year BETWEEN 1 AND 4),
 semester integer NOT NULL CHECK (semester BETWEEN 1 AND 8),
 section integer NOT NULL CHECK (section BETWEEN 1 AND 4),
 section_id uuid REFERENCES academic_sections(id) ON DELETE CASCADE,
 day integer NOT NULL CHECK (day BETWEEN 0 AND 6),
 period integer NOT NULL CHECK (period BETWEEN 1 AND 12),
 subject_id uuid REFERENCES subjects(id) ON DELETE SET NULL,
 teacher_id uuid REFERENCES faculty(id) ON DELETE RESTRICT,
 room_id uuid REFERENCES classrooms(id) ON DELETE RESTRICT,
 lab_group text CHECK (lab_group IN ('A','B')),
 start_time time,
 status text NOT NULL DEFAULT 'published' CHECK (status IN ('draft','published')),
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK (lab_group IS NULL OR source_group <> ''),
 UNIQUE(source_type,source_id,source_group,section_id,day,period)
);
CREATE INDEX IF NOT EXISTS timetable_reservations_scope
 ON timetable_reservations(batch,year,semester,status,day,period);
CREATE TABLE IF NOT EXISTS timetable_reservation_migration_state(
 id boolean PRIMARY KEY DEFAULT true CHECK(id), backfilled_at timestamptz NOT NULL DEFAULT now()
);
-- Rebuild the reservations from already published versioned and manual schedules.
-- Conflicting rows abort the transaction with a detailed list; none are ignored.
DO $$
DECLARE conflicts text;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM timetable_reservation_migration_state) THEN
 DELETE FROM timetable_reservations;
 IF EXISTS (SELECT 1 FROM timetable_schedule_versions v JOIN timetable_schedule_events e ON e.version_id=v.id WHERE v.status='published' AND e.entry_type='lab' AND (
   (SELECT count(*) FROM timetable_schedule_event_staff st WHERE st.event_id=e.id AND st.staff_role IN ('main','second_person'))<2 OR
   (SELECT count(*) FROM timetable_schedule_event_rooms er WHERE er.event_id=e.id AND er.room_role='lab')<2
 )) THEN
  RAISE EXCEPTION 'Published lab backfill found a split lab without two assigned teachers and two lab rooms. Repair those published events before rerunning this migration.' USING ERRCODE='23514';
 END IF;
 INSERT INTO timetable_reservations(source_type,source_id,source_group,batch,year,semester,section,section_id,day,period,subject_id,teacher_id,room_id,lab_group,start_time)
 WITH event_rows AS (
  SELECT s.academic_year batch,s.year_number year,s.semester_number semester,
   COALESCE(NULLIF(regexp_replace(s.section_name,'[^0-9]','','g'),''),'1')::int section,
   s.id section_id,e.id event_id,e.event_type,e.entry_type,e.day_of_week day,e.period_start,e.period_end,
   COALESCE(e.subject_id,ss.subject_id) subject_id,
   (SELECT faculty_id FROM timetable_schedule_event_staff st WHERE st.event_id=e.id AND st.staff_role='main' ORDER BY faculty_id LIMIT 1) teacher_a,
   (SELECT faculty_id FROM timetable_schedule_event_staff st WHERE st.event_id=e.id AND st.staff_role='second_person' ORDER BY faculty_id LIMIT 1) teacher_b,
   (SELECT classroom_id FROM timetable_schedule_event_rooms r WHERE r.event_id=e.id AND r.room_role='lab' ORDER BY classroom_id LIMIT 1) room_a,
   (SELECT classroom_id FROM timetable_schedule_event_rooms r WHERE r.event_id=e.id AND r.room_role='lab' ORDER BY classroom_id LIMIT 1 OFFSET 1) room_b,
   (SELECT classroom_id FROM timetable_schedule_event_rooms r WHERE r.event_id=e.id AND r.room_role<>'lab' ORDER BY classroom_id LIMIT 1) room_regular,
   (e.metadata->>'startTime')::time start_time
  FROM timetable_schedule_versions v JOIN timetable_schedule_events e ON e.version_id=v.id
  JOIN timetable_schedule_event_sections es ON es.event_id=e.id JOIN academic_sections s ON s.id=es.academic_section_id
  LEFT JOIN semester_subjects ss ON ss.id=e.semester_subject_id
  WHERE v.status='published' AND e.event_type<>'elective_block'
  ), expanded_raw AS (
   SELECT 'schedule_event'::text source_type,event_id source_id,section_id::text source_group,batch,year,semester,section,section_id,day,
    p period,subject_id,teacher_a teacher_id,CASE WHEN entry_type='lab' THEN room_a ELSE room_regular END room_id,
    CASE WHEN entry_type='lab' THEN 'A'::text ELSE NULL::text END lab_group,start_time,
    row_number() OVER(PARTITION BY event_id,p,CASE WHEN entry_type='lab' THEN section_id END ORDER BY section_id) resource_rank
   FROM event_rows CROSS JOIN LATERAL generate_series(period_start,period_end) p
   UNION ALL
   SELECT 'schedule_event',event_id,section_id::text||':B',batch,year,semester,section,section_id,day,p,subject_id,teacher_b,room_b,'B',start_time,1::bigint
   FROM event_rows CROSS JOIN LATERAL generate_series(period_start,period_end) p WHERE entry_type='lab'
  ), expanded AS (
   SELECT source_type,source_id,source_group,batch,year,semester,section,section_id,day,period,subject_id,
    CASE WHEN resource_rank=1 THEN teacher_id END teacher_id,CASE WHEN resource_rank=1 THEN room_id END room_id,lab_group,start_time
   FROM expanded_raw
 ), elective_rows AS (
  SELECT s.academic_year batch,s.year_number year,s.semester_number semester,
   COALESCE(NULLIF(regexp_replace(s.section_name,'[^0-9]','','g'),''),'1')::int section,s.id section_id,
   e.id event_id,g.id group_id,ss.subject_id,g.faculty_id teacher_id,
   (SELECT classroom_id FROM timetable_schedule_elective_group_rooms gr WHERE gr.group_id=g.id ORDER BY classroom_id LIMIT 1) room_id,
   e.day_of_week day,e.period_start,e.period_end,(e.metadata->>'startTime')::time start_time
  FROM timetable_schedule_versions v JOIN timetable_schedule_events e ON e.version_id=v.id
  JOIN timetable_schedule_elective_groups g ON g.event_id=e.id
  JOIN timetable_schedule_elective_group_sections gs ON gs.group_id=g.id
  JOIN academic_sections s ON s.id=gs.academic_section_id JOIN semester_subjects ss ON ss.id=g.semester_subject_id
  WHERE v.status='published'
  ), elective_expanded AS (
   SELECT er.*,p period,row_number() OVER(PARTITION BY er.event_id,er.group_id,p ORDER BY er.section_id) resource_rank
   FROM elective_rows er CROSS JOIN LATERAL generate_series(er.period_start,er.period_end) p
  ), all_rows AS (
   SELECT * FROM expanded
  UNION ALL
   SELECT 'schedule_event',event_id,'elective:'||group_id||':'||section_id,batch,year,semester,section,section_id,day,period,subject_id,
    CASE WHEN resource_rank=1 THEN teacher_id END,CASE WHEN resource_rank=1 THEN room_id END,NULL,start_time
   FROM elective_expanded
 ) SELECT source_type,source_id,source_group,batch,year,semester,section,section_id,day,period,subject_id,teacher_id,room_id,lab_group,start_time FROM all_rows;

 -- Backfill manual published compatibility rows (generated rows are represented above).
 INSERT INTO timetable_reservations(source_type,source_id,batch,year,semester,section,section_id,day,period,subject_id,teacher_id,room_id,start_time)
 WITH manual AS (
  SELECT t.*,x.academic_year batch,x.year_number year,x.semester_number semester,x.section_name,
   COALESCE(NULLIF(regexp_replace(x.section_name,'[^0-9]','','g'),''),'1')::int section,
   greatest(1,(SELECT count(DISTINCT t2.start_time)::int FROM timetable t2 WHERE t2.academic_section_id=t.academic_section_id AND t2.day_of_week=t.day_of_week AND t2.start_time<=t.start_time)) first_period,
   greatest(1,ceil(extract(epoch FROM (t.end_time-t.start_time))/3000.0)::int) span
  FROM timetable t JOIN academic_sections x ON x.id=t.academic_section_id
  WHERE t.status='published' AND t.generated_version_id IS NULL
 )
 SELECT 'manual_timetable',m.id,m.batch,m.year,m.semester,m.section,m.academic_section_id,m.day_of_week,p.period,
  m.subject_id,m.faculty_id,m.classroom_id,CASE WHEN p.period=m.first_period THEN m.start_time END
 FROM manual m CROSS JOIN LATERAL generate_series(m.first_period,m.first_period+m.span-1) p(period);

 SELECT string_agg(detail,E'\n' ORDER BY detail) INTO conflicts FROM (
  SELECT 'TEACHER '||teacher_id||' day '||day||' period '||period||': '||string_agg(batch||' Year '||year||' Section '||section||' ('||source_type||'/'||source_id||')', ' <> ' ORDER BY source_type,source_id) detail
  FROM timetable_reservations WHERE teacher_id IS NOT NULL AND status='published' GROUP BY teacher_id,day,period HAVING count(*)>1
  UNION ALL
  SELECT 'ROOM '||room_id||' day '||day||' period '||period||': '||string_agg(batch||' Year '||year||' Section '||section||' ('||source_type||'/'||source_id||')', ' <> ' ORDER BY source_type,source_id)
  FROM timetable_reservations WHERE room_id IS NOT NULL AND status='published' GROUP BY room_id,day,period HAVING count(*)>1
  UNION ALL
  SELECT 'FIRST PERIOD TEACHER '||teacher_id||': '||string_agg(batch||' Year '||year||' Section '||section||' day '||day||' ('||source_type||'/'||source_id||')',' <> ' ORDER BY source_type,source_id)
  FROM timetable_reservations WHERE teacher_id IS NOT NULL AND status='published' AND period=1 GROUP BY teacher_id HAVING count(*)>1
  UNION ALL
  SELECT 'SECTION '||batch||' Year '||year||' Section '||section||' day '||day||' period '||period||' group '||coalesce(lab_group,'normal')||': '||string_agg(source_type||'/'||source_id,' <> ' ORDER BY source_type,source_id)
  FROM timetable_reservations WHERE status='published' GROUP BY batch,year,section,day,period,lab_group HAVING count(*)>1
 ) c;
 IF conflicts IS NOT NULL THEN RAISE EXCEPTION 'Published timetable reservation conflicts; resolve every listed double-booking and rerun migration:%',E'\n'||conflicts USING ERRCODE='23505'; END IF;

 -- Legacy text-only drafts cannot be reserved. A published legacy version with no
 -- matching mapped academic-section rows is treated as a migration error below.
 IF to_regclass('timetable_versions') IS NOT NULL THEN
  SELECT string_agg(v.id||' ('||v.name||')',E'\n' ORDER BY v.created_at) INTO conflicts
  FROM timetable_versions v WHERE v.status='published' AND NOT EXISTS(SELECT 1 FROM timetable_reservations r WHERE r.source_type='legacy_slot' AND r.source_id=v.id);
  IF conflicts IS NOT NULL THEN RAISE EXCEPTION 'Published text-only timetable_versions require section/resource mapping before migration; no rows were skipped:%',E'\n'||conflicts USING ERRCODE='23514'; END IF;
 END IF;
  SELECT string_agg('SECTION '||batch||' Year '||year||' Section '||section||' day '||day||' period '||period||': normal class and lab group overlap',E'\n' ORDER BY batch,year,section,day,period) INTO conflicts
   FROM (SELECT batch,year,section,day,period FROM timetable_reservations WHERE status='published' GROUP BY batch,year,section,day,period HAVING bool_or(lab_group IS NULL) AND bool_or(lab_group IS NOT NULL)) overlap;
  IF conflicts IS NOT NULL THEN RAISE EXCEPTION 'Published timetable section conflicts:%',E'\n'||conflicts USING ERRCODE='23505'; END IF;
  INSERT INTO timetable_reservation_migration_state DEFAULT VALUES;
 END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS timetable_reservations_teacher_slot ON timetable_reservations(teacher_id,day,period) WHERE status='published' AND teacher_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS timetable_reservations_room_slot ON timetable_reservations(room_id,day,period) WHERE status='published' AND room_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS timetable_reservations_first_period_teacher ON timetable_reservations(teacher_id) WHERE status='published' AND teacher_id IS NOT NULL AND period=1;
CREATE UNIQUE INDEX IF NOT EXISTS timetable_reservations_section_regular ON timetable_reservations(batch,year,section,day,period) WHERE status='published' AND lab_group IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS timetable_reservations_section_lab_group ON timetable_reservations(batch,year,section,day,period,lab_group) WHERE status='published' AND lab_group IS NOT NULL;
CREATE OR REPLACE FUNCTION prevent_timetable_section_cross_group() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.status='published' AND EXISTS (SELECT 1 FROM timetable_reservations r WHERE r.status='published' AND r.id<>NEW.id AND r.batch=NEW.batch AND r.year=NEW.year AND r.section=NEW.section AND r.day=NEW.day AND r.period=NEW.period AND ((r.lab_group IS NULL) <> (NEW.lab_group IS NULL))) THEN
  RAISE EXCEPTION 'Section % Year % has a normal/lab collision at day %, period %',NEW.section,NEW.year,NEW.day,NEW.period USING ERRCODE='23505';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS timetable_reservation_section_cross_group ON timetable_reservations;
CREATE TRIGGER timetable_reservation_section_cross_group BEFORE INSERT OR UPDATE ON timetable_reservations FOR EACH ROW EXECUTE FUNCTION prevent_timetable_section_cross_group();

CREATE OR REPLACE FUNCTION require_reservations_before_timetable_publish() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected_count bigint; reserved_count bigint;
BEGIN
 IF NEW.status='published' AND OLD.status<>'published' THEN
  SELECT coalesce(sum((e.period_end-e.period_start+1)*sections.section_count*CASE WHEN e.entry_type='lab' THEN 2 ELSE 1 END),0)
   INTO expected_count FROM timetable_schedule_events e
   JOIN LATERAL(SELECT count(*) section_count FROM timetable_schedule_event_sections es WHERE es.event_id=e.id) sections ON true
   WHERE e.version_id=NEW.id;
  SELECT count(*) INTO reserved_count FROM timetable_reservations r JOIN timetable_schedule_events e ON e.id=r.source_id
   WHERE e.version_id=NEW.id AND r.source_type='schedule_event' AND r.status='published';
  IF expected_count=0 OR reserved_count<expected_count THEN
   RAISE EXCEPTION 'A timetable cannot be published without complete active resource reservations (expected %, found %)',expected_count,reserved_count USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS timetable_version_reservation_gate ON timetable_schedule_versions;
CREATE TRIGGER timetable_version_reservation_gate BEFORE UPDATE OF status ON timetable_schedule_versions FOR EACH ROW EXECUTE FUNCTION require_reservations_before_timetable_publish();

CREATE OR REPLACE FUNCTION release_outdated_timetable_reservations() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='published' AND NEW.status<>'published' THEN
  DELETE FROM timetable_reservations WHERE source_type='schedule_event' AND source_id IN(SELECT id FROM timetable_schedule_events WHERE version_id=NEW.id);
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS timetable_version_reservation_release ON timetable_schedule_versions;
CREATE TRIGGER timetable_version_reservation_release AFTER UPDATE OF status ON timetable_schedule_versions FOR EACH ROW EXECUTE FUNCTION release_outdated_timetable_reservations();

-- Keep direct/manual writes to the compatibility table inside the same ledger.
CREATE OR REPLACE FUNCTION mirror_manual_timetable_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sec academic_sections%ROWTYPE; period_no integer; span integer; p integer;
BEGIN
 IF TG_OP<>'INSERT' THEN DELETE FROM timetable_reservations WHERE source_type='manual_timetable' AND source_id=OLD.id; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 IF NEW.status<>'published' OR NEW.generated_version_id IS NOT NULL THEN RETURN NEW; END IF;
 SELECT * INTO sec FROM academic_sections WHERE id=NEW.academic_section_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'Manual timetable needs a valid section before publication'; END IF;
 SELECT count(DISTINCT start_time)::int INTO period_no FROM timetable
  WHERE academic_section_id=NEW.academic_section_id AND day_of_week=NEW.day_of_week AND start_time<=NEW.start_time;
 period_no:=greatest(1,period_no);
 span:=greatest(1,ceil(extract(epoch FROM (NEW.end_time-NEW.start_time))/3000.0)::int);
 FOR p IN period_no..(period_no+span-1) LOOP
  INSERT INTO timetable_reservations(source_type,source_id,batch,year,semester,section,section_id,day,period,subject_id,teacher_id,room_id,start_time)
  VALUES('manual_timetable',NEW.id,sec.academic_year,sec.year_number,sec.semester_number,
   COALESCE(NULLIF(regexp_replace(sec.section_name,'[^0-9]','','g'),''),'1')::int,sec.id,NEW.day_of_week,p,
   NEW.subject_id,NEW.faculty_id,NEW.classroom_id,CASE WHEN p=period_no THEN NEW.start_time END);
 END LOOP;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS timetable_manual_reservation_mirror ON timetable;
CREATE TRIGGER timetable_manual_reservation_mirror AFTER INSERT OR UPDATE OR DELETE ON timetable FOR EACH ROW EXECUTE FUNCTION mirror_manual_timetable_reservation();

-- The old text-only generator cannot safely map names to canonical IDs. Prevent
-- future direct status updates; its publish route is directed to the versioned flow.
CREATE OR REPLACE FUNCTION block_unmapped_legacy_timetable_publish() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.status='published' AND OLD.status<>'published' THEN
  RAISE EXCEPTION 'This legacy text-only timetable cannot be published because it has no canonical section/resource IDs. Use the Academic Coordinator timetable generator.' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
DO $$ BEGIN
 IF to_regclass('timetable_versions') IS NOT NULL THEN
  EXECUTE 'DROP TRIGGER IF EXISTS timetable_legacy_publish_guard ON timetable_versions';
  EXECUTE 'CREATE TRIGGER timetable_legacy_publish_guard BEFORE UPDATE OF status ON timetable_versions FOR EACH ROW EXECUTE FUNCTION block_unmapped_legacy_timetable_publish()';
 END IF;
END $$;
