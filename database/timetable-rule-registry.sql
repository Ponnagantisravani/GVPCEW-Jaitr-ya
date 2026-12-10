-- Additive, semester-aware registry for timetable rules. Existing JSON settings
-- remain in place so deployed clients can continue using the current routes.
CREATE TABLE IF NOT EXISTS timetable_rule_definitions (
  code text PRIMARY KEY,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  scope_type text NOT NULL CHECK(scope_type IN ('always','college','department','year','semester','teacher','section','subject','room')),
  default_mode text NOT NULL DEFAULT 'preferred' CHECK(default_mode IN ('strict','preferred')),
  can_ignore boolean NOT NULL DEFAULT true,
  params_schema jsonb NOT NULL DEFAULT '{"type":"object"}'::jsonb,
  default_weight integer NOT NULL DEFAULT 1 CHECK(default_weight BETWEEN 0 AND 1000000),
  evaluator_key text NOT NULL,
  seeded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS timetable_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  department_id uuid REFERENCES departments(id) ON DELETE CASCADE,
  program text,
  academic_year text,
  year_of_study integer CHECK(year_of_study BETWEEN 1 AND 4),
  semester integer CHECK(semester BETWEEN 1 AND 8),
  scope_type text NOT NULL CHECK(scope_type IN ('always','college','department','year','semester','teacher','section','subject','room')),
  scope_ref uuid,
  rule_code text NOT NULL REFERENCES timetable_rule_definitions(code) ON UPDATE CASCADE ON DELETE RESTRICT,
  params jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(params)='object'),
  mode text NOT NULL CHECK(mode IN ('strict','preferred','ignored')),
  weight integer NOT NULL DEFAULT 1 CHECK(weight BETWEEN 0 AND 1000000),
  source text NOT NULL DEFAULT 'coordinator' CHECK(source IN ('system','coordinator','hod','faculty_request')),
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','pending_review')),
  note text NOT NULL DEFAULT '',
  inherited_from_rule_id uuid REFERENCES timetable_rules(id) ON DELETE SET NULL,
  seed_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK((scope_type IN ('teacher','section','subject','room')) = (scope_ref IS NOT NULL)),
  CHECK(scope_type<>'year' OR year_of_study IS NOT NULL),
  CHECK(scope_type<>'semester' OR semester IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS timetable_rules_context ON timetable_rules
 (department_id,program,academic_year,year_of_study,semester,scope_type,rule_code,status);
CREATE INDEX IF NOT EXISTS timetable_rules_scope_ref ON timetable_rules(scope_type,scope_ref) WHERE scope_ref IS NOT NULL;
ALTER TABLE timetable_rules ADD COLUMN IF NOT EXISTS seed_key text;
CREATE UNIQUE INDEX IF NOT EXISTS timetable_rules_seed_key ON timetable_rules(seed_key) WHERE seed_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS teacher_constraint_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teacher_id uuid NOT NULL REFERENCES faculty(id) ON DELETE CASCADE,
  department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  program text NOT NULL DEFAULT 'B.Tech',
  academic_year text NOT NULL,
  year_of_study integer NOT NULL CHECK(year_of_study BETWEEN 1 AND 4),
  semester integer NOT NULL CHECK(semester BETWEEN 1 AND 8),
  free_text text NOT NULL CHECK(length(trim(free_text)) BETWEEN 1 AND 4000),
  parsed_rules jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(parsed_rules)='array'),
  status text NOT NULL DEFAULT 'new' CHECK(status IN ('new','applied','edited','declined_by_coordinator')),
  reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS teacher_constraint_requests_inbox
 ON teacher_constraint_requests(department_id,academic_year,semester,status,created_at DESC);
CREATE INDEX IF NOT EXISTS teacher_constraint_requests_teacher
 ON teacher_constraint_requests(teacher_id,created_at DESC);

CREATE TABLE IF NOT EXISTS rule_change_log (
  id bigserial PRIMARY KEY,
  rule_id uuid REFERENCES timetable_rules(id) ON DELETE SET NULL,
  rule_code text NOT NULL,
  action text NOT NULL CHECK(action IN ('create','update','delete','copy')),
  old_value jsonb,
  new_value jsonb,
  changed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS rule_change_log_rule ON rule_change_log(rule_id,changed_at DESC);

-- Reuse the existing lab-course row IDs as stable course references. Legacy
-- lab assignments become locked main-pool mappings, preserving their current
-- allowed locations until a coordinator explicitly configures alternatives.
CREATE TABLE IF NOT EXISTS lab_course_rooms (
  course_id uuid PRIMARY KEY REFERENCES lab_courses(id) ON DELETE CASCADE,
  department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  program text NOT NULL,
  academic_year text NOT NULL,
  year_of_study integer NOT NULL CHECK(year_of_study BETWEEN 1 AND 4),
  semester integer NOT NULL CHECK(semester BETWEEN 1 AND 8),
  course_code text NOT NULL,
  main_pool_id uuid NOT NULL REFERENCES lab_venues(id) ON DELETE RESTRICT,
  alternate_pool_id uuid REFERENCES lab_venues(id) ON DELETE RESTRICT,
  alternate_max_sections integer CHECK(alternate_max_sections IS NULL OR alternate_max_sections BETWEEN 1 AND 100),
  locked boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK(alternate_pool_id IS NULL OR alternate_pool_id<>main_pool_id),
  CHECK(NOT locked OR alternate_pool_id IS NULL)
);
CREATE INDEX IF NOT EXISTS lab_course_rooms_context ON lab_course_rooms
 (department_id,program,academic_year,year_of_study,semester,course_code);

INSERT INTO lab_course_rooms(course_id,department_id,program,academic_year,year_of_study,semester,course_code,main_pool_id,locked)
SELECT lc.id,lc.department_id,lc.program,lc.academic_year,lc.year_number,lc.semester_number,lc.course_code,vr.venue_id,true
FROM lab_courses lc
JOIN labs l ON l.id=lc.lab_id
JOIN lab_venue_rooms vr ON vr.classroom_id=l.room_id
ON CONFLICT(course_id) DO NOTHING;

-- Seed the immutable rule catalog. Rule instances and requests are editable;
-- definitions describe valid scopes, parameters and solver evaluators.
INSERT INTO timetable_rule_definitions
 (code,title,description,scope_type,default_mode,can_ignore,params_schema,default_weight,evaluator_key)
VALUES
 ('no_teacher_clash','No teacher clashes','A teacher cannot teach two events at once.','always','strict',false,'{"type":"object"}',0,'no_teacher_clash'),
 ('no_room_clash','No room clashes','A room cannot host overlapping events.','always','strict',false,'{"type":"object"}',0,'no_room_clash'),
 ('weekly_periods_match','Weekly periods match assignments','Scheduled weekly work matches the approved assignment sheet.','always','strict',false,'{"type":"object"}',0,'weekly_periods_match'),
 ('lab_continuous','Labs stay continuous','Lab blocks use the configured length and do not cross lunch.','always','strict',false,'{"type":"object","properties":{"length":{"type":"integer","minimum":1,"maximum":12},"never_across_lunch":{"type":"boolean"}},"required":["length","never_across_lunch"]}',0,'lab_continuous'),
 ('cross_year_busy','Published cross-year busy slots','Published slots in other years remain reserved.','always','strict',false,'{"type":"object"}',0,'cross_year_busy'),
 ('lab_start_slots','Allowed lab starts','Restrict lab starts to listed period numbers or times.','college','strict',true,'{"type":"object","properties":{"starts":{"type":"array","items":{"type":["integer","string"]},"minItems":1}},"required":["starts"]}',0,'lab_start_slots'),
 ('lab_room_lock','Lab room pools','Set a main lab pool and optional backup pool with a section cap.','subject','strict',true,'{"type":"object","properties":{"main_pool_id":{"type":"string"},"alternate_pool_id":{"type":["string","null"]},"alternate_max_sections":{"type":["integer","null"],"minimum":1},"locked":{"type":"boolean"}},"required":["main_pool_id","locked"]}',0,'lab_room_lock'),
 ('elective_sync','Electives share a time','All sections in an elective group meet at the same time.','subject','strict',true,'{"type":"object","properties":{"groups":{"type":"array"}}}',0,'elective_sync'),
 ('elective_then_lab_forbidden','No elective before lab','Selected teachers cannot teach a lab immediately after an elective.','teacher','strict',true,'{"type":"object","properties":{"teacher_ids":{"type":"array","items":{"type":"string"}}},"required":["teacher_ids"]}',0,'elective_then_lab_forbidden'),
 ('first_hour_caps','First-hour limits','Limit first-hour theory, lab and total assignments.','teacher','strict',true,'{"type":"object","properties":{"max_theory":{"type":"integer","minimum":0},"max_lab":{"type":"integer","minimum":0},"max_total":{"type":"integer","minimum":0},"allowed_combos":{"type":"array"}},"required":["max_theory","max_lab","max_total"]}',0,'first_hour_caps'),
 ('never_first_hour','Avoid the first period','A teacher cannot be assigned to the first period.','teacher','strict',true,'{"type":"object"}',0,'never_first_hour'),
 ('availability_window','Teacher availability window','Restrict teaching to specified days and periods.','teacher','strict',true,'{"type":"object"}',0,'availability_window'),
 ('avoid_slot','Avoid a specific slot','A teacher should not be assigned on a specified day and period.','teacher','strict',true,'{"type":"object","properties":{"day":{"type":"integer","minimum":1,"maximum":6},"period":{"type":"integer","minimum":1,"maximum":12}},"required":["day","period"]}',0,'avoid_slot'),
 ('finish_by','Finish by a time','Limit the final teaching time, with optional extended days.','teacher','strict',true,'{"type":"object","properties":{"last_period":{"type":["integer","string"]},"extended_days":{"type":"integer","minimum":0,"maximum":6},"extended_to":{"type":["integer","string","null"]}},"required":["last_period","extended_days"]}',0,'finish_by'),
 ('fixed_slot','Fixed placement','Keep a subject-section event in a specified cell.','section','strict',true,'{"type":"object","properties":{"subject_id":{"type":"string"},"day":{"type":"integer","minimum":1,"maximum":6},"period":{"type":"integer","minimum":1,"maximum":12}},"required":["day","period"]}',0,'fixed_slot'),
 ('required_slot','Required placement','Require a teacher or class event in one or more specified weekly cells.','teacher','strict',true,'{"type":"object","properties":{"slots":{"type":"array","items":{"type":"object","properties":{"day":{"type":"integer","minimum":1,"maximum":6},"period":{"type":"integer","minimum":1,"maximum":12},"subject_code":{"type":"string"}},"required":["day","period"]},"minItems":1}},"required":["slots"]}',0,'required_slot'),
 ('subject_not_first_hour','Subject avoids the first hour','Prevent a configured subject from using the first period.','subject','strict',true,'{"type":"object","properties":{"period":{"type":"integer","minimum":1,"maximum":12}},"required":["period"]}',0,'subject_not_first_hour'),
 ('library_once','Library once per week','Schedule one library period for each section per week.','section','strict',true,'{"type":"object","properties":{"periods_per_week":{"type":"integer","minimum":1,"maximum":1}},"required":["periods_per_week"]}',0,'library_once'),
 ('ii_year_pehv_last_slot','II-year PEHV last period','Place II-year PEHV in the last teaching period of a day.','subject','strict',true,'{"type":"object","properties":{"last_teaching_period":{"type":"integer","minimum":1,"maximum":12}},"required":["last_teaching_period"]}',0,'ii_year_pehv_last_slot'),
 ('social_activity_not_first_hour','Social activities avoid the first hour','Do not schedule social activity or life-skills subjects in the first period.','subject','strict',true,'{"type":"object","properties":{"period":{"type":"integer","minimum":1,"maximum":12}},"required":["period"]}',0,'social_activity_not_first_hour'),
 ('no_back_to_back','Avoid back-to-back classes','Prefer or require gaps between a teacher’s classes.','teacher','preferred',true,'{"type":"object","properties":{"days_allowed":{"type":"integer","minimum":0,"maximum":6},"exception_days":{"type":"integer","minimum":0,"maximum":6},"legacy_key":{"type":"string"},"legacy_preference":{"type":"string"}}}',5,'no_back_to_back'),
 ('subject_once_per_day','Subject once per day','Limit repeated subject meetings within a day.','section','preferred',true,'{"type":"object","properties":{"max_per_day":{"type":"integer","minimum":1,"maximum":12},"strict_for_teacher_ids":{"type":"array","items":{"type":"string"}},"legacy_key":{"type":"string"},"legacy_preference":{"type":"string"}}}',5,'subject_once_per_day'),
 ('max_morning_labs','Maximum morning labs','Limit a teacher’s morning lab assignments.','teacher','preferred',true,'{"type":"object","properties":{"max":{"type":"integer","minimum":0,"maximum":6}},"required":["max"]}',5,'max_morning_labs'),
 ('one_lab_per_day','At most one lab per day','Limit lab blocks for a teacher or section each day.','teacher','strict',true,'{"type":"object","properties":{"max":{"type":"integer","minimum":1,"maximum":6}},"required":["max"]}',0,'one_lab_per_day'),
 ('max_periods_per_day','Daily teaching limit','Limit a teacher’s total periods per day.','teacher','strict',true,'{"type":"object","properties":{"max":{"type":"integer","minimum":1,"maximum":12}},"required":["max"]}',0,'max_periods_per_day'),
 ('lunch_shift','Lunch shift','Allow a section’s lunch to move on a limited number of days.','section','preferred',true,'{"type":"object","properties":{"to_time":{"type":"string"},"max_days":{"type":"integer","minimum":0,"maximum":6}},"required":["to_time","max_days"]}',5,'lunch_shift'),
 ('free_period_after_lab','Free period after lab','Reserve recovery periods after lab teaching.','teacher','preferred',true,'{"type":"object","properties":{"periods":{"type":"integer","minimum":0,"maximum":6}},"required":["periods"]}',5,'free_period_after_lab'),
 ('library_counselling_honours','Library, counselling and honours','Place configured recurring section activities and honours periods.','semester','strict',true,'{"type":"object"}',0,'library_counselling_honours'),
 ('max_sections_in_labs','Maximum sections in labs','Limit concurrent sections using lab pools.','college','strict',true,'{"type":"object","properties":{"max":{"type":"integer","minimum":1,"maximum":100}},"required":["max"]}',0,'max_sections_in_labs'),
 ('avoid_gaps','Avoid schedule gaps','Reduce gaps in teacher and section schedules.','teacher','preferred',true,'{"type":"object"}',3,'avoid_gaps'),
 ('first_hour_fairness','Spread first-hour assignments','Spread first-hour teaching across available teachers.','department','preferred',true,'{"type":"object"}',3,'first_hour_fairness'),
 ('minimize_room_changes','Reduce room changes','Prefer stable room assignments between timetable drafts.','year','preferred',true,'{"type":"object"}',3,'minimize_room_changes')
 ,('timetable_stability','Stay close to the previous timetable','Prefer placements that keep the current timetable stable.','semester','preferred',true,'{"type":"object","properties":{"legacy_key":{"type":"string"},"legacy_preference":{"type":"string"}}}',3,'timetable_stability')
 ,('legacy_spread_first_periods','Migrated: spread first-hour assignments','Compatibility rule migrated from the previous semester preference.','semester','preferred',true,'{"type":"object","properties":{"legacy_key":{"type":"string"},"legacy_preference":{"type":"string"}}}',3,'first_hour_fairness')
 ,('legacy_no_repeat','Migrated: avoid repeating a subject daily','Compatibility rule migrated from the previous semester preference.','semester','preferred',true,'{"type":"object","properties":{"legacy_key":{"type":"string"},"legacy_preference":{"type":"string"}}}',3,'subject_once_per_day')
 ,('legacy_avoid_gaps','Migrated: avoid timetable gaps','Compatibility rule migrated from the previous semester preference.','semester','preferred',true,'{"type":"object","properties":{"legacy_key":{"type":"string"},"legacy_preference":{"type":"string"}}}',3,'avoid_gaps')
 ,('legacy_max_consecutive','Migrated: limit consecutive classes','Compatibility rule migrated from the previous semester preference.','semester','preferred',true,'{"type":"object","properties":{"legacy_key":{"type":"string"},"legacy_preference":{"type":"string"}}}',3,'no_back_to_back')
 ,('legacy_fewer_room_changes','Migrated: reduce room changes','Compatibility rule migrated from the previous semester preference.','semester','preferred',true,'{"type":"object","properties":{"legacy_key":{"type":"string"},"legacy_preference":{"type":"string"}}}',3,'minimize_room_changes')
 ,('legacy_stability','Migrated: preserve timetable stability','Compatibility rule migrated from the previous semester preference.','semester','preferred',true,'{"type":"object","properties":{"legacy_key":{"type":"string"},"legacy_preference":{"type":"string"}}}',3,'timetable_stability')
ON CONFLICT(code) DO UPDATE SET
 title=excluded.title,description=excluded.description,scope_type=excluded.scope_type,
 default_mode=excluded.default_mode,can_ignore=excluded.can_ignore,
 params_schema=excluded.params_schema,default_weight=excluded.default_weight,
 evaluator_key=excluded.evaluator_key;

-- Preserve every saved availability JSON value as a strict rule instance; the
-- old table stays authoritative for old screens until later integration stages.
INSERT INTO timetable_rules
 (department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note)
SELECT ta.department_id,NULL,ta.academic_year,(ta.semester_number+1)/2,ta.semester_number,'teacher',ta.faculty_id,'availability_window',
       CASE WHEN jsonb_typeof(ta.availability)='object' THEN ta.availability ELSE '{}'::jsonb END,'strict',0,'coordinator','active','Migrated from teacher_availability; source value retained.'
FROM teacher_availability ta
WHERE NOT EXISTS (
 SELECT 1 FROM timetable_rules r WHERE r.department_id=ta.department_id AND r.academic_year=ta.academic_year
  AND r.semester=ta.semester_number AND r.scope_type='teacher' AND r.scope_ref=ta.faculty_id
  AND r.rule_code='availability_window' AND r.source='coordinator' AND r.note LIKE 'Migrated from teacher_availability%'
);

INSERT INTO timetable_rules
 (department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note)
SELECT ta.department_id,NULL,ta.academic_year,(ta.semester_number+1)/2,ta.semester_number,'teacher',ta.faculty_id,'first_hour_caps',
       jsonb_build_object('max_theory',least(6,greatest(0,CASE WHEN ta.availability->>'firstPeriodLimit' ~ '^-?[0-9]+$' THEN (ta.availability->>'firstPeriodLimit')::integer ELSE 1 END)),
         'max_lab',1,'max_total',6,'legacy_first_period_limit',CASE WHEN ta.availability->>'firstPeriodLimit' ~ '^-?[0-9]+$' THEN (ta.availability->>'firstPeriodLimit')::integer ELSE 1 END),
       'strict',0,'coordinator','active','Migrated from teacher_availability firstPeriodLimit; source value retained.'
FROM teacher_availability ta
WHERE NOT EXISTS (
 SELECT 1 FROM timetable_rules r WHERE r.department_id=ta.department_id AND r.academic_year=ta.academic_year
  AND r.semester=ta.semester_number AND r.scope_type='teacher' AND r.scope_ref=ta.faculty_id
  AND r.rule_code='first_hour_caps' AND r.source='coordinator' AND r.note LIKE 'Migrated from teacher_availability firstPeriodLimit%'
);

-- Migrate the legacy preference sliders into semester-level Preferred rules.
WITH legacy AS (
 SELECT g.department_id,g.program,g.academic_year,g.semester_number,
        pref.key,pref.value #>> '{}' preference,
        CASE pref.key WHEN 'spreadFirstPeriods' THEN 'legacy_spread_first_periods'
          WHEN 'noRepeat' THEN 'legacy_no_repeat'
          WHEN 'avoidGaps' THEN 'legacy_avoid_gaps'
          WHEN 'maxConsecutive' THEN 'legacy_max_consecutive'
          WHEN 'fewerRoomChanges' THEN 'legacy_fewer_room_changes'
          WHEN 'stability' THEN 'legacy_stability' END rule_code
 FROM generation_rules g CROSS JOIN LATERAL jsonb_each(coalesce(g.rules->'preferences','{}'::jsonb)) pref
 WHERE pref.key IN ('spreadFirstPeriods','noRepeat','avoidGaps','maxConsecutive','fewerRoomChanges','stability')
)
INSERT INTO timetable_rules(department_id,program,academic_year,semester,scope_type,rule_code,params,mode,weight,source,status,note)
SELECT department_id,program,academic_year,semester_number,'semester',rule_code,
       jsonb_build_object('legacy_key',key,'legacy_preference',preference),
       'preferred',CASE lower(preference) WHEN 'high' THEN 5 WHEN 'medium' THEN 3 ELSE 1 END,
       'coordinator','active','Migrated from generation_rules; source value retained.'
FROM legacy l WHERE rule_code IS NOT NULL AND NOT EXISTS (
 SELECT 1 FROM timetable_rules r WHERE r.department_id=l.department_id AND r.program=l.program
  AND r.academic_year=l.academic_year AND r.semester=l.semester_number AND r.scope_type='semester'
  AND r.rule_code=l.rule_code AND r.params->>'legacy_key'=l.key
);

-- Keep the current synchronous run history accessible while introducing the
-- richer run record used by the upcoming asynchronous API stage.
CREATE TABLE IF NOT EXISTS timetable_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  scope jsonb NOT NULL DEFAULT '{}'::jsonb,
  rule_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  input_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','pre_check','solving','improving','done','infeasible','failed','cancelled')),
  budget_seconds integer NOT NULL DEFAULT 20 CHECK(budget_seconds BETWEEN 1 AND 300),
  started_at timestamptz,
  finished_at timestamptz,
  best_score numeric,
  violations jsonb NOT NULL DEFAULT '[]'::jsonb,
  suggestions jsonb NOT NULL DEFAULT '[]'::jsonb,
  result_ref uuid REFERENCES timetable_schedule_versions(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS timetable_runs_scope ON timetable_runs(department_id,created_at DESC);

-- Suggestions are durable and independently decidable; only Accept writes a
-- rule change, while Ignore leaves the source rule untouched.
CREATE TABLE IF NOT EXISTS timetable_run_suggestions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 run_id uuid NOT NULL REFERENCES timetable_runs(id) ON DELETE CASCADE,
 rule_id uuid REFERENCES timetable_rules(id) ON DELETE SET NULL,
 suggestion jsonb NOT NULL CHECK(jsonb_typeof(suggestion)='object'),
 proposed_rule jsonb NOT NULL CHECK(jsonb_typeof(proposed_rule)='object'),
 cost jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(cost)='object'),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','ignored')),
 decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
 decided_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK((status='pending')=(decided_at IS NULL))
);
CREATE INDEX IF NOT EXISTS timetable_run_suggestions_run ON timetable_run_suggestions(run_id,status,created_at);
ALTER TABLE rule_change_log ADD COLUMN IF NOT EXISTS run_id uuid REFERENCES timetable_runs(id) ON DELETE SET NULL;
ALTER TABLE rule_change_log ADD COLUMN IF NOT EXISTS suggestion_id uuid REFERENCES timetable_run_suggestions(id) ON DELETE SET NULL;
ALTER TABLE rule_change_log DROP CONSTRAINT IF EXISTS rule_change_log_action_check;
ALTER TABLE rule_change_log ADD CONSTRAINT rule_change_log_action_check
 CHECK(action IN ('create','update','delete','copy','accept_suggestion'));

INSERT INTO timetable_runs(id,department_id,scope,input_snapshot,status,budget_seconds,started_at,finished_at,best_score,violations,result_ref,created_by,created_at)
SELECT g.id,g.department_id,
       jsonb_build_object('academic_year',g.academic_year,'semester',g.semester_number,
         'years',coalesce(g.inputs_snapshot->'years','[]'::jsonb)),
       coalesce(g.inputs_snapshot,'{}'::jsonb),
       CASE g.status WHEN 'queued' THEN 'queued' WHEN 'solving' THEN 'solving' WHEN 'succeeded' THEN 'done'
         WHEN 'infeasible' THEN 'infeasible' ELSE 'failed' END,
       greatest(1,least(300,coalesce(nullif(g.inputs_snapshot->>'timeLimitSeconds','')::integer,45))),
       g.created_at,CASE WHEN g.status IN ('succeeded','infeasible','failed') THEN g.created_at+coalesce(g.solve_time_ms,0)*interval '1 millisecond' END,
       CASE WHEN g.result_snapshot->>'objective' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (g.result_snapshot->>'objective')::numeric END,
       coalesce(g.result_snapshot->'warnings','[]'::jsonb)||coalesce(g.result_snapshot->'notPlaced','[]'::jsonb),g.schedule_version_id,g.created_by,g.created_at
FROM generation_runs g ON CONFLICT(id) DO NOTHING;
