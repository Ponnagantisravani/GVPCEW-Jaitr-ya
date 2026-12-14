-- Step 3 extends the existing Rooms and Labs setup for generator input.
-- Physical rooms remain in classrooms/labs; lab_venues are the pool and pair
-- records; section_home_rooms remains the source for section overrides.
ALTER TABLE lab_venues ADD COLUMN IF NOT EXISTS block text;
ALTER TABLE lab_venues ADD COLUMN IF NOT EXISTS seats integer;
ALTER TABLE lab_venues ADD COLUMN IF NOT EXISTS sections_at_time integer NOT NULL DEFAULT 1;
ALTER TABLE lab_venues ADD COLUMN IF NOT EXISTS used_together boolean NOT NULL DEFAULT false;
ALTER TABLE lab_venues DROP CONSTRAINT IF EXISTS lab_venues_seats_check;
ALTER TABLE lab_venues ADD CONSTRAINT lab_venues_seats_check CHECK(seats IS NULL OR seats BETWEEN 1 AND 5000);
ALTER TABLE lab_venues DROP CONSTRAINT IF EXISTS lab_venues_sections_at_time_check;
ALTER TABLE lab_venues ADD CONSTRAINT lab_venues_sections_at_time_check CHECK(sections_at_time BETWEEN 1 AND 100);
ALTER TABLE lab_course_rooms ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'strict';
ALTER TABLE lab_course_rooms DROP CONSTRAINT IF EXISTS lab_course_rooms_mode_check;
ALTER TABLE lab_course_rooms ADD CONSTRAINT lab_course_rooms_mode_check CHECK(mode IN ('strict','preferred'));
ALTER TABLE lab_course_rooms ADD COLUMN IF NOT EXISTS blocks_per_section_per_week integer NOT NULL DEFAULT 1;
ALTER TABLE lab_course_rooms DROP CONSTRAINT IF EXISTS lab_course_rooms_blocks_check;
ALTER TABLE lab_course_rooms ADD CONSTRAINT lab_course_rooms_blocks_check CHECK(blocks_per_section_per_week BETWEEN 1 AND 4);
UPDATE lab_course_rooms SET mode=CASE WHEN alternate_pool_id IS NULL THEN 'strict' ELSE 'preferred' END
 WHERE mode='strict' AND alternate_pool_id IS NOT NULL;
UPDATE lab_course_rooms m SET blocks_per_section_per_week=lc.periods_per_week
 FROM lab_courses lc WHERE lc.id=m.course_id AND m.blocks_per_section_per_week=1 AND lc.periods_per_week BETWEEN 1 AND 4;
UPDATE lab_venues v SET
 block=coalesce(v.block,(SELECT min(c.block) FROM lab_venue_rooms vr JOIN classrooms c ON c.id=vr.classroom_id WHERE vr.venue_id=v.id)),
 seats=coalesce(v.seats,(SELECT min(coalesce(c.seats,c.capacity)) FROM lab_venue_rooms vr JOIN classrooms c ON c.id=vr.classroom_id WHERE vr.venue_id=v.id)),
 used_together=coalesce(v.used_together,(SELECT count(*)>1 FROM lab_venue_rooms vr WHERE vr.venue_id=v.id));

CREATE OR REPLACE VIEW lab_pools AS
 SELECT v.id,v.venue_name AS name,v.year_numbers,v.subject_codes,v.active,
        coalesce(array_agg(c.id ORDER BY c.room_code) FILTER (WHERE c.id IS NOT NULL),'{}'::uuid[]) AS room_ids,
        coalesce(array_agg(c.room_code ORDER BY c.room_code) FILTER (WHERE c.id IS NOT NULL),'{}'::text[]) AS room_numbers,
        v.block,v.seats,v.sections_at_time,v.used_together
 FROM lab_venues v LEFT JOIN lab_venue_rooms vr ON vr.venue_id=v.id
 LEFT JOIN classrooms c ON c.id=vr.classroom_id
 GROUP BY v.id;

-- Preserve all existing room groups and give the reference CSE room pairs a
-- useful default concurrency; coordinators can edit these values on save.
UPDATE lab_venues SET sections_at_time=CASE WHEN venue_name='Projects Lab' THEN 1 ELSE 1 END,
 used_together=(SELECT count(*)>1 FROM lab_venue_rooms r WHERE r.venue_id=lab_venues.id)
WHERE venue_name IN ('CSLAB1 + CSLAB2','CSLAB3 + CSLAB4','Projects Lab');
