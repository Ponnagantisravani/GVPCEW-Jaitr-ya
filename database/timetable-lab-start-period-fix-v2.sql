-- Repair the legacy system default saved with string period values. With the
-- standard six-period day and lunch after P3, the 12:00 start is P4.
-- Preserve custom coordinator values and the rule's current Strict/Preferred mode.
UPDATE public.timetable_rules
SET params = jsonb_set(coalesce(params, '{}'::jsonb), '{starts}', '[1,4]'::jsonb, true),
    updated_at = now()
WHERE scope_type = 'college'
  AND department_id IS NULL
  AND rule_code = 'lab_start_slots'
  AND source = 'system'
  AND note = 'Step 2 default: shared college resource rule.'
  AND params->'starts' IN ('["1","5"]'::jsonb, '[1,5]'::jsonb);
