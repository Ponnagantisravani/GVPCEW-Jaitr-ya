-- For the standard six-period grid with lunch after period 3, a three-period
-- afternoon lab begins in period 4. Period 5 cannot fit a three-period block.
-- Correct only the legacy college default; keep other coordinator choices.
UPDATE public.timetable_rules
SET params = jsonb_set(params, '{starts}', '[1,4]'::jsonb, true),
    updated_at = now()
WHERE rule_code = 'lab_start_slots'
  AND scope_type = 'college'
  AND department_id IS NULL
  AND params->'starts' = '[1,5]'::jsonb;
