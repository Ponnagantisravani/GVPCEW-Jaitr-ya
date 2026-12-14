ALTER TABLE room_pool_settings
  ALTER COLUMN room_count_rule SET DEFAULT 'all_assigned_rooms';

ALTER TABLE room_pool_settings
  DROP CONSTRAINT IF EXISTS room_pool_settings_room_count_rule_check;

ALTER TABLE room_pool_settings
  ADD CONSTRAINT room_pool_settings_room_count_rule_check
  CHECK (room_count_rule IN ('all_assigned_rooms','n_minus_2','n_minus_3'));

-- n - 2 was the previous default in the setup screen. Move existing
-- installations to the new default; coordinators can still choose n - 2/3.
UPDATE room_pool_settings
SET room_count_rule='all_assigned_rooms'
WHERE room_count_rule='n_minus_2';
