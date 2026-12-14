-- Room planning preference used by the Rooms and Labs setup workspace.
ALTER TABLE room_pool_settings
  ADD COLUMN IF NOT EXISTS room_count_rule text NOT NULL DEFAULT 'all_assigned_rooms';

ALTER TABLE room_pool_settings
  DROP CONSTRAINT IF EXISTS room_pool_settings_room_count_rule_check;

ALTER TABLE room_pool_settings
  ADD CONSTRAINT room_pool_settings_room_count_rule_check
  CHECK (room_count_rule IN ('all_assigned_rooms','n_minus_2','n_minus_3'));
