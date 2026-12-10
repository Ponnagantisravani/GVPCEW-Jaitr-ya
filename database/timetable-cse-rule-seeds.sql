-- Idempotent CSE defaults for III CSE / semester 6 and II CSE / semester 4.
-- References are resolved from the database here; solver inputs use UUIDs only.
-- A missing department, section, or faculty account simply produces no seed.
WITH targets AS (
 SELECT DISTINCT d.id department_id,
   COALESCE((SELECT min(s.program) FROM coordinator_assignment_sheets s WHERE s.department_id=d.id),'B.Tech CSE') program,
   a.academic_year,a.year_number, a.semester_number
 FROM departments d JOIN academic_sections a ON a.department_id=d.id
 WHERE regexp_replace(lower(d.name),'[^a-z]','','g') LIKE '%computerscienceengineering%'
   AND ((a.year_number=3 AND a.semester_number=6) OR (a.year_number=2 AND a.semester_number=4))
), seeds AS (
 SELECT department_id,program,academic_year,year_number,semester_number,'department'::text scope_type,
   NULL::uuid scope_ref,'lab_start_slots'::text rule_code,'{"starts":[1,5]}'::jsonb params,
   'strict'::text mode,0 weight,'lab-starts'::text seed_part,
   'Labs may start at 08:40 or 12:00.'::text note FROM targets
 UNION ALL
 SELECT department_id,program,academic_year,year_number,semester_number,'always',NULL,'no_teacher_clash',
   '{}','strict',0,'no-teacher-clashes','A teacher cannot be scheduled in two places at once.' FROM targets
 UNION ALL
 SELECT department_id,program,academic_year,year_number,semester_number,'always',NULL,'no_room_clash',
   '{}','strict',0,'no-room-clashes','A room cannot be scheduled for overlapping events.' FROM targets
 UNION ALL
 SELECT department_id,program,academic_year,year_number,semester_number,'always',NULL,'weekly_periods_match',
   '{"require_full_grid":true}','strict',0,'weekly-periods','Every assigned weekly period must be scheduled.' FROM targets
 UNION ALL
 SELECT department_id,program,academic_year,year_number,semester_number,'always',NULL,'lab_continuous',
   '{"length":3,"never_across_lunch":true}','strict',0,'continuous-labs','Labs use one continuous three-period block.' FROM targets
 UNION ALL
 SELECT department_id,program,academic_year,year_number,semester_number,'always',NULL,'cross_year_busy',
   '{}','strict',0,'published-busy','Published classes in other years reserve their teachers and rooms.' FROM targets
 UNION ALL
 SELECT department_id,program,academic_year,year_number,semester_number,'department',NULL,'max_sections_in_labs',
   '{"max":1}','strict',0,'lab-pool-capacity','A lab pool hosts one section at a time.' FROM targets
 UNION ALL
 SELECT department_id,program,academic_year,year_number,semester_number,'semester',NULL,'elective_sync',
   '{}','strict',0,'elective-synchronization','Configured parallel elective groups share a time.' FROM targets
 UNION ALL
 SELECT department_id,program,academic_year,year_number,semester_number,'department',NULL,'free_period_after_lab',
   '{"periods":1}','preferred',5,'recovery-after-lab','Prefer a recovery period after lab teaching.' FROM targets
 UNION ALL
 SELECT department_id,program,academic_year,year_number,semester_number,'semester',NULL,'library_counselling_honours',
   '{}','strict',0,'recurring-activities','Recurring section activities and honours follow the approved assignment sheet.' FROM targets
 UNION ALL
 SELECT department_id,program,academic_year,year_number,semester_number,'department',NULL,'first_hour_fairness',
   '{}','preferred',3,'first-hour-fairness','Spread first-hour assignments where feasible.' FROM targets
)
INSERT INTO timetable_rules(department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note,seed_key)
SELECT department_id,program,academic_year,year_number,semester_number,scope_type,scope_ref,rule_code,params,mode,weight,
   'coordinator','active',note,'cse:'||department_id||':'||academic_year||':'||year_number||':'||semester_number||':'||seed_part
FROM seeds ON CONFLICT(seed_key) WHERE seed_key IS NOT NULL DO NOTHING;

-- Teachers absent from the named CSE limits receive the documented default.
WITH targets AS (
 SELECT DISTINCT d.id department_id,
   COALESCE((SELECT min(s.program) FROM coordinator_assignment_sheets s WHERE s.department_id=d.id),'B.Tech CSE') program,
   a.academic_year,a.year_number,a.semester_number
 FROM departments d JOIN academic_sections a ON a.department_id=d.id
 WHERE regexp_replace(lower(d.name),'[^a-z]','','g') LIKE '%computerscienceengineering%'
   AND ((a.year_number=3 AND a.semester_number=6) OR (a.year_number=2 AND a.semester_number=4))
), teachers AS (
 SELECT DISTINCT t.*,f.id faculty_id,u.full_name FROM targets t JOIN faculty f ON f.department_id=t.department_id AND f.active
 JOIN users u ON u.id=f.user_id AND u.active
 WHERE NOT EXISTS(SELECT 1 FROM timetable_rules r WHERE r.seed_key='cse:'||t.department_id||':'||t.academic_year||':'||t.year_number||':'||t.semester_number||':teacher:'||f.id||':first-hour-cap')
), seeds AS (
 SELECT *, 'first_hour_caps'::text rule_code,'{"max_theory":2,"max_lab":2,"max_total":1000}'::jsonb params,
   'strict'::text mode,0 weight,'default-first-hour-cap'::text suffix,'Default first-hour limits for '||full_name note FROM teachers
 UNION ALL
 SELECT *, 'max_morning_labs','{"max":2}','preferred',100,'default-morning-labs','Avoid a third morning lab for '||full_name FROM teachers
 UNION ALL
 SELECT *, 'one_lab_per_day','{"max":1}','strict',0,'default-one-lab-per-day','A teacher has at most one lab block per day.' FROM teachers
 UNION ALL
 SELECT *, 'no_back_to_back','{"days_allowed":0}','preferred',100,'default-no-back-to-back','Avoid adjacent classes for '||full_name FROM teachers
)
INSERT INTO timetable_rules(department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note,seed_key)
SELECT department_id,program,academic_year,year_number,semester_number,'teacher',faculty_id,rule_code,params,mode,weight,
 'coordinator','active',note,'cse:'||department_id||':'||academic_year||':'||year_number||':'||semester_number||':teacher:'||faculty_id||':'||suffix
FROM seeds ON CONFLICT(seed_key) WHERE seed_key IS NOT NULL DO NOTHING;

WITH targets AS (
 SELECT DISTINCT d.id department_id,
   COALESCE((SELECT min(s.program) FROM coordinator_assignment_sheets s WHERE s.department_id=d.id),'B.Tech CSE') program,
   a.academic_year,a.year_number,a.semester_number
 FROM departments d JOIN academic_sections a ON a.department_id=d.id
 WHERE regexp_replace(lower(d.name),'[^a-z]','','g') LIKE '%computerscienceengineering%'
   AND ((a.year_number=3 AND a.semester_number=6) OR (a.year_number=2 AND a.semester_number=4))
), caps(display_name,max_theory,max_lab,max_total) AS (VALUES
 ('Mrs. B. Devi',1,1,1),('R. Neelima',1,1,1),('Mrs. KVS Mounica',1,1,2),
 ('Mrs. M. Aswini',1,1,2),('Ms. R. Archana',1,1,2),('Hari Krishna',2,2,2),
 ('Ms. D. Brundavathi',1,2,3),('V.S. Shiva Ranjini',2,2,2),('Mrs. YAV Lakshmi Prasanna',1,2,3),
 ('Mrs. Gowtami Annapurna',1,1,2),('Mrs. K. Sirisha',1,2,3),('Mrs. K. Suneetha',1,1,2),
 ('Dr. P. Muralidhar',1,1,1),('VSSVDP',2,2,2),('Mrs. V. Sai Swathi Priya',1,2,3),
 ('Dr. BLV. Vinay Kumar',4,4,4),('Dr. Indu',1,1,1),('Dr. V. Lakshman Rao',1,1,1),
 ('K. Valli Krishnaveni',1,1,1),('Dr. G. Sankara Rao',1,1,1)
), teachers AS (
 SELECT DISTINCT t.*,f.id faculty_id,c.max_theory,c.max_lab,c.max_total,u.full_name
 FROM targets t CROSS JOIN caps c JOIN users u ON lower(trim(u.full_name))=lower(trim(c.display_name))
 JOIN faculty f ON f.user_id=u.id AND f.department_id=t.department_id
), seeds AS (
 SELECT *, 'first_hour_caps'::text rule_code,
   jsonb_build_object('max_theory',max_theory,'max_lab',max_lab,'max_total',max_total) params,
   'strict'::text mode,0 weight,'first-hour-cap'::text seed_part,
   'Seeded first-hour limits for '||full_name note FROM teachers
 UNION ALL
 SELECT *, 'no_back_to_back',
   jsonb_build_object('days_allowed',CASE WHEN lower(full_name)='mrs. a. abhilasha' THEN 1 ELSE 0 END,
     'exception_days',CASE WHEN lower(full_name)='mrs. a. abhilasha' THEN 1 ELSE 0 END,
     'allowed_subject_codes',CASE WHEN lower(full_name)='prof. m. sashi' THEN '["ML"]'::jsonb ELSE '[]'::jsonb END),
   'preferred',100,'back-to-back','Avoid adjacent classes; Abhilasha may have one exception day.' FROM teachers
 UNION ALL
 SELECT *, 'one_lab_per_day','{"max":1}','strict',0,'one-lab-per-day','A teacher has at most one lab block per day.' FROM teachers
 UNION ALL
 SELECT *, 'max_morning_labs','{"max":2}','preferred',100,'morning-lab-cap','A third morning lab is strongly discouraged.' FROM teachers
)
INSERT INTO timetable_rules(department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note,seed_key)
SELECT department_id,program,academic_year,year_number,semester_number,'teacher',faculty_id,rule_code,params,mode,weight,
 'coordinator','active',note,'cse:'||department_id||':'||academic_year||':'||year_number||':'||semester_number||':teacher:'||faculty_id||':'||seed_part
FROM seeds ON CONFLICT(seed_key) WHERE seed_key IS NOT NULL DO NOTHING;

WITH targets AS (
 SELECT DISTINCT d.id department_id,
   COALESCE((SELECT min(s.program) FROM coordinator_assignment_sheets s WHERE s.department_id=d.id),'B.Tech CSE') program,
   a.academic_year,a.year_number,a.semester_number,f.id faculty_id,r.rule_code,r.params,r.mode,r.weight,r.seed_part,r.note
 FROM departments d JOIN academic_sections a ON a.department_id=d.id
 CROSS JOIN (VALUES
  ('Mrs. A. Abhilasha','availability_window','{"days":[2,3,4,5],"unavailable_periods":[1]}','strict',0,'availability','Tuesday to Friday only; no first period.'),
  ('Dr. G. Sankara Rao','required_slot','{"slots":[{"day":3,"period":1}]}','strict',0,'sankara-wednesday-first','Required Wednesday first period.'),
  ('K. Valli Krishnaveni','required_slot','{"slots":[{"day":3,"period":3},{"day":4,"period":3}]}','strict',0,'valli-required-periods','Required Wednesday and Thursday third period.'),
  ('K. Valli Krishnaveni','availability_window','{"unavailable_periods_by_day":{"3":[1,2],"4":[1,2]}}','strict',0,'valli-unavailable','Unavailable Wednesday and Thursday first and second periods.'),
  ('Dr. C.H. Nookaraju','avoid_slot','{"day":4,"period":7,"subject_code":"IPR"}','strict',0,'nookaraju-ipr','IPR is unavailable Thursday last period.'),
  ('Dr. BLV. Vinay Kumar','finish_by','{"last_period":6,"extended_days":1,"extended_to":7}','strict',0,'vinay-finish','Finish by 12:50 except one day until 1:40.'),
  ('Mrs. A. Abhilasha','no_back_to_back','{"days_allowed":1,"exception_days":1}','preferred',100,'abhilasha-back-to-back','Back-to-back classes are allowed on at most one day.'),
  ('Prof. M. Sashi','no_back_to_back','{"days_allowed":0,"allowed_subject_codes":["ML"]}','preferred',100,'sashi-back-to-back','Sashi’s forced ML pairs are the one back-to-back exception.'),
  ('Prof. M. Sashi','availability_window','{"days":[3,4],"subjects":["ML"]}','strict',0,'sashi-ml-days','III CSE ML may only be Wednesday or Thursday.')
 ) AS r(display_name,rule_code,params,mode,weight,seed_part,note)
 JOIN users u ON lower(trim(u.full_name))=lower(trim(r.display_name))
 JOIN faculty f ON f.user_id=u.id AND f.department_id=d.id
 WHERE regexp_replace(lower(d.name),'[^a-z]','','g') LIKE '%computerscienceengineering%'
   AND ((a.year_number=3 AND a.semester_number=6) OR (a.year_number=2 AND a.semester_number=4))
)
INSERT INTO timetable_rules(department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note,seed_key)
SELECT department_id,program,academic_year,year_number,semester_number,'teacher',faculty_id,rule_code,params::jsonb,mode,weight,
 'coordinator','active',note,'cse:'||department_id||':'||academic_year||':'||year_number||':'||semester_number||':teacher:'||faculty_id||':'||seed_part
FROM targets ON CONFLICT(seed_key) WHERE seed_key IS NOT NULL DO NOTHING;

WITH targets AS (
 SELECT DISTINCT d.id department_id,
   COALESCE((SELECT min(s.program) FROM coordinator_assignment_sheets s WHERE s.department_id=d.id),'B.Tech CSE') program,
   a.academic_year,a.year_number,a.semester_number,f.id faculty_id,r.display_name
 FROM departments d JOIN academic_sections a ON a.department_id=d.id
 CROSS JOIN (VALUES('Dr. Indu'),('Mrs. KVS Mounica'),('Ms. Y. Sowmya')) r(display_name)
 JOIN users u ON lower(trim(u.full_name))=lower(trim(r.display_name))
 JOIN faculty f ON f.user_id=u.id AND f.department_id=d.id
 WHERE regexp_replace(lower(d.name),'[^a-z]','','g') LIKE '%computerscienceengineering%'
   AND ((a.year_number=3 AND a.semester_number=6) OR (a.year_number=2 AND a.semester_number=4))
)
INSERT INTO timetable_rules(department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note,seed_key)
SELECT department_id,program,academic_year,year_number,semester_number,'teacher',faculty_id,'elective_then_lab_forbidden',
 jsonb_build_object('teacher_ids',jsonb_build_array(faculty_id)),'strict',0,'coordinator','active',
 'Do not schedule an elective followed immediately by a lab for '||display_name,
 'cse:'||department_id||':'||academic_year||':'||year_number||':'||semester_number||':teacher:'||faculty_id||':elective-lab'
FROM targets ON CONFLICT(seed_key) WHERE seed_key IS NOT NULL DO NOTHING;

WITH targets AS (
 SELECT DISTINCT d.id department_id,
   COALESCE((SELECT min(s.program) FROM coordinator_assignment_sheets s WHERE s.department_id=d.id),'B.Tech CSE') program,
   a.academic_year,a.year_number,a.semester_number,a.id section_id
 FROM departments d JOIN academic_sections a ON a.department_id=d.id
 WHERE regexp_replace(lower(d.name),'[^a-z]','','g') LIKE '%computerscienceengineering%'
   AND ((a.year_number=3 AND a.semester_number=6) OR (a.year_number=2 AND a.semester_number=4))
), seeds AS (
 SELECT t.*, 'subject_once_per_day'::text rule_code,jsonb_build_object('max_per_day',2,'respect_weekly_count',true,'strict_for_teacher_ids',coalesce((select jsonb_agg(f.id) from faculty f join users u on u.id=f.user_id where f.department_id=t.department_id and lower(trim(u.full_name))='dr. blv. vinay kumar'),'[]'::jsonb)) params,
   'preferred'::text mode,100 weight,'subject-repeat'::text seed_part,
   'Avoid repeating a theory subject in a section on the same day.'::text note FROM targets t
 UNION ALL
 SELECT t.*, 'lunch_shift','{"to_time":"12:00","max_days":1}','strict',0,'lunch-shift',
   'Lunch may move to 12:00 on at most one day for this section.' FROM targets t
 UNION ALL
 SELECT t.*, 'library_once','{"periods_per_week":1}','strict',0,'library-once',
   'Schedule library exactly once per week for this section.' FROM targets t
 UNION ALL
 SELECT t.*, 'ii_year_pehv_last_slot','{"last_teaching_period":7}','strict',0,'pehv-last-period',
   'II-year PEHV belongs in the last teaching period.' FROM targets t WHERE t.year_number=2
 UNION ALL
 SELECT t.*, 'social_activity_not_first_hour','{"period":1}','strict',0,'social-activity-not-first',
   'Social Activities must not be scheduled in the first period.' FROM targets t WHERE t.year_number=2
)
INSERT INTO timetable_rules(department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note,seed_key)
SELECT department_id,program,academic_year,year_number,semester_number,'section',section_id,rule_code,params,mode,weight,
 'coordinator','active',note,'cse:'||department_id||':'||academic_year||':'||year_number||':'||semester_number||':section:'||section_id||':'||seed_part
FROM seeds ON CONFLICT(seed_key) WHERE seed_key IS NOT NULL DO NOTHING;

WITH target_sections AS (
 SELECT DISTINCT d.id department_id,
   COALESCE((SELECT min(s.program) FROM coordinator_assignment_sheets s WHERE s.department_id=d.id),'B.Tech CSE') program,
   a.academic_year,a.year_number,a.semester_number,a.id section_id,su.id subject_id
 FROM departments d JOIN academic_sections a ON a.department_id=d.id
 JOIN subjects su ON su.department_id=d.id
 WHERE regexp_replace(lower(d.name),'[^a-z]','','g') LIKE '%computerscienceengineering%'
   AND a.year_number=2 AND a.semester_number=4 AND upper(a.section_name)='CSC'
   AND lower(su.name)='principles of cybersecurity'
)
INSERT INTO timetable_rules(department_id,program,academic_year,year_of_study,semester,scope_type,scope_ref,rule_code,params,mode,weight,source,status,note,seed_key)
SELECT department_id,program,academic_year,year_number,semester_number,'section',section_id,'fixed_slot',
 jsonb_build_object('subject_id',subject_id,'day',4,'period',3),'strict',0,'coordinator','active',
 'II CSC Principles of Cybersecurity is fixed Thursday at 10:20.',
 'cse:'||department_id||':'||academic_year||':'||year_number||':'||semester_number||':section:'||section_id||':muralidhar-cybersecurity'
FROM target_sections ON CONFLICT(seed_key) WHERE seed_key IS NOT NULL DO NOTHING;
