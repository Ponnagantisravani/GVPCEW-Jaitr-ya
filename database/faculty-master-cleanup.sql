-- Official faculty directory. Referenced legacy identities are archived rather
-- than deleted so timetable, workload, and attendance history remains intact.
ALTER TABLE faculty ADD COLUMN IF NOT EXISTS short_form text;

CREATE TABLE IF NOT EXISTS faculty_directory_archive (
  faculty_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  full_name text NOT NULL,
  employee_code text,
  department_id uuid,
  archived_at timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL
);

CREATE TEMP TABLE official_faculty_master (
  full_name text NOT NULL,
  short_form text,
  name_keys text[] NOT NULL
) ON COMMIT DROP;

INSERT INTO official_faculty_master(full_name,short_form,name_keys) VALUES
 ('Prof. M. Sashi','Prof. MS',ARRAY['msashi','shashi']),
 ('Dr. P. V. S. Lakshmi Jagadhamba','Dr. PVSLJ',ARRAY['pvslakshmijagadhamba','pvsljagadamaba']),
 ('Dr. N. Sharmili','Dr. NS',ARRAY['nsharmili']),
 ('Dr. N. Venu Gopal','Dr. NV',ARRAY['nvenugopal']),
 ('Dr. V. Lakshman Rao','Dr. VLR',ARRAY['vlakshmanrao','vlakshmanarao','vlaxmanrai']),
 ('Dr. S. Sumahasan','Dr. SSH',ARRAY['ssumahasan','shumhasan','ssh']),
 ('Dr. K. Rohini',NULL,ARRAY['krohini']),
 ('Dr. G. Sankara Rao','Dr. GSR',ARRAY['gsankararao','gshankarrao']),
 ('Dr. Indu','Dr. DI',ARRAY['dindu','indu']),
 ('Dr. P. Muralidhar','Dr. PMR',ARRAY['pmuralidhar','pmuralidharao']),
 ('Dr. BLV. Vinay Kumar','Dr. BLWK',ARRAY['blvvinaykumar']),
 ('Mrs. K. Suneetha','KS',ARRAY['ksuneetha']),
 ('Ms. Y. Sowmya','YS',ARRAY['ysowmya']),
 ('Mrs. Gowtami Annapurna','VGA',ARRAY['gowtamiannapurna','vgowtamiannapurna','bgowthamiannapur']),
 ('Mrs. KVS Mounica','KVSm',ARRAY['kvsmounica']),
 ('Mrs. M. Aswini','MA',ARRAY['maswini']),
 ('Ms. R. Archana','RA',ARRAY['rarchana']),
 ('Mrs. YAV Lakshmi Prasanna','YAVLP',ARRAY['yavlakshmiprasanna']),
 ('Mrs. K. Sirisha','KSR',ARRAY['ksirisha']),
 ('Mrs. D. Sarvani','DS',ARRAY['dsarvani']),
 ('Mrs. V. Sai Swathi Priya','VSSP',ARRAY['vsswathipriya']),
 ('P. Srilakshmi Sravani','PSLS',ARRAY['pslsravani','psrilakshmisravani']),
 ('Ms. P. Mounica','P.M',ARRAY['pmounica']),
 ('Mrs. K. Lakshmi','KL',ARRAY['klakshmi']),
 ('Mrs. A. Abhilasha','PA',ARRAY['aabhilasha','pabhilasha']),
 ('Mrs. Y. Gayatri','YG',ARRAY['ygayatri','ygaytri','gayatri']),
 ('Ms. BKH Prasoona','BKHP',ARRAY['bkhprasoona']),
 ('Mrs. B. Devi',NULL,ARRAY['bdevi']),
 ('Mrs. B. Vijaya Lakshmi',NULL,ARRAY['bvijayalakshmi','vijayalakshmi']),
 ('Ms. D. Brundavathi','DB',ARRAY['dbrundavathi','dbrundavath']),
 ('Ms. B. Suvidha','BS',ARRAY['bsuvidha','suvidha','suvida']);

-- Pick one existing profile per official identity, preferring an exact match
-- and a real institutional account. Other matching variants remain archived
-- when history references them.
CREATE TEMP TABLE official_faculty_choice (
  full_name text,
  short_form text,
  faculty_id uuid
) ON COMMIT DROP;

INSERT INTO official_faculty_choice(full_name,short_form,faculty_id)
SELECT m.full_name,m.short_form,chosen.id
FROM official_faculty_master m
LEFT JOIN LATERAL (
  SELECT f.id
  FROM faculty f
  JOIN users u ON u.id=f.user_id
  WHERE f.normalized_name=ANY(m.name_keys) OR u.full_name=m.full_name
  ORDER BY (u.full_name=m.full_name) DESC,f.active DESC,(f.normalized_name=m.name_keys[1]) DESC,
           (u.email NOT LIKE '%@faculty.invalid' AND u.email NOT LIKE 'manual.%') DESC,
           (f.employee_code LIKE 'TT-%') DESC,
           f.created_at,f.id
  LIMIT 1
) chosen ON true;

-- Create disabled-login directory stubs only for official names not represented
-- by any current profile. Their synthetic addresses require account setup.
DO $$
DECLARE m record; new_user uuid; new_faculty uuid; email_value text; code_value text;
BEGIN
  FOR m IN SELECT * FROM official_faculty_choice WHERE faculty_id IS NULL LOOP
    email_value := 'master.' || regexp_replace(lower(m.full_name),'[^a-z0-9]+','-','g') || '@faculty.invalid';
    code_value := 'MASTER-' || upper(substr(md5(m.full_name),1,12));
    INSERT INTO users(full_name,email,password_hash,role,active)
    VALUES(m.full_name,email_value,'!account-setup-required!','faculty',true)
    RETURNING id INTO new_user;
    INSERT INTO user_roles(user_id,role) VALUES(new_user,'faculty') ON CONFLICT DO NOTHING;
    INSERT INTO faculty(user_id,department_id,employee_code,designation,normalized_name,short_form,active,needs_review)
    VALUES(new_user,NULL,code_value,'Faculty',
      regexp_replace(lower(m.full_name),'[^[:alnum:]]','','g'),m.short_form,true,true)
    RETURNING id INTO new_faculty;
    UPDATE official_faculty_choice SET faculty_id=new_faculty WHERE full_name=m.full_name;
  END LOOP;
END $$;

-- Set the required official spellings and short forms on the selected master
-- profiles. PONNAGANTI SRAVANI is intentionally left unchanged.
UPDATE faculty f
SET active=true,short_form=c.short_form,normalized_name=regexp_replace(
  regexp_replace(lower(c.full_name),'^(dr|mr|mrs|ms|miss|prof|professor)[.[:space:]]+',''),
  '[^[:alnum:]]+','','g')
FROM official_faculty_choice c WHERE f.id=c.faculty_id;
UPDATE users u SET full_name=c.full_name
FROM official_faculty_choice c JOIN faculty f ON f.id=c.faculty_id
WHERE u.id=f.user_id;

-- Retire names outside the official directory, including duplicate profiles.
-- Preserve any profile referenced by another table in the archive; delete only
-- unused rows. Do not alter user accounts or their non-faculty roles.
DO $$
DECLARE person record; ref_row record; has_ref boolean; ref_count bigint; archive_reason text;
BEGIN
  FOR person IN
    SELECT fa.id,fa.user_id,u.full_name,fa.employee_code,fa.department_id
    FROM faculty fa JOIN users u ON u.id=fa.user_id
    WHERE fa.id NOT IN (SELECT faculty_id FROM official_faculty_choice)
      AND u.full_name <> 'PONNAGANTI SRAVANI'
  LOOP
    ref_count := 0;
    IF EXISTS(SELECT 1 FROM official_faculty_master m WHERE person.full_name IS NOT NULL AND
      (SELECT f.normalized_name FROM faculty f WHERE f.id=person.id)=ANY(m.name_keys)) THEN
      archive_reason := 'Alternate profile for an official faculty name; retained for historical references';
    ELSE
      archive_reason := 'Outside the official master; retained for historical references';
    END IF;
    FOR ref_row IN
      SELECT c.conrelid::regclass AS table_name,
        string_agg(format('r.%I=f.%I',src.attname,dst.attname),' AND ' ORDER BY ck.ord) AS join_condition
      FROM pg_constraint c
      JOIN unnest(c.conkey,c.confkey) WITH ORDINALITY ck(source_attnum,target_attnum,ord) ON true
      JOIN pg_attribute src ON src.attrelid=c.conrelid AND src.attnum=ck.source_attnum
      JOIN pg_attribute dst ON dst.attrelid=c.confrelid AND dst.attnum=ck.target_attnum
      WHERE c.confrelid='faculty'::regclass AND c.contype='f'
      GROUP BY c.oid,c.conrelid
    LOOP
      EXECUTE format('SELECT EXISTS(SELECT 1 FROM %s r JOIN faculty f ON %s WHERE f.id=$1)',
        ref_row.table_name,ref_row.join_condition)
        INTO has_ref USING person.id;
      IF has_ref THEN ref_count:=ref_count+1; END IF;
    END LOOP;
    IF ref_count>0 THEN
      INSERT INTO faculty_directory_archive(faculty_id,user_id,full_name,employee_code,department_id,reason)
      VALUES(person.id,person.user_id,person.full_name,person.employee_code,person.department_id,archive_reason)
      ON CONFLICT(faculty_id) DO UPDATE SET full_name=excluded.full_name,reason=excluded.reason;
      UPDATE faculty SET active=false,short_form=NULL WHERE id=person.id;
    ELSE
      DELETE FROM faculty WHERE id=person.id;
    END IF;
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS faculty_active_directory_idx ON faculty(department_id,active);
