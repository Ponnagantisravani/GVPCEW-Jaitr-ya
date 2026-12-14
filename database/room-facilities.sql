ALTER TABLE classrooms
 ADD COLUMN IF NOT EXISTS facilities jsonb NOT NULL DEFAULT '{}'::jsonb;

DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='classrooms_facilities_object_check') THEN
  ALTER TABLE classrooms ADD CONSTRAINT classrooms_facilities_object_check
   CHECK(jsonb_typeof(facilities)='object');
 END IF;
END $$;
