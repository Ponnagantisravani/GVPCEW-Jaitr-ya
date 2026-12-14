ALTER TABLE room_pool_settings
  DROP CONSTRAINT IF EXISTS room_pool_settings_room_count_rule_check;

ALTER TABLE room_pool_settings
  ADD CONSTRAINT room_pool_settings_room_count_rule_check
  CHECK (room_count_rule IN ('all_assigned_rooms','n_minus_1','n_minus_2','n_minus_3'));

CREATE TABLE IF NOT EXISTS section_other_away_blocks (
  department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  academic_year text NOT NULL,
  academic_section_id uuid NOT NULL REFERENCES academic_sections(id) ON DELETE CASCADE,
  blocks_per_week integer NOT NULL DEFAULT 0 CHECK (blocks_per_week BETWEEN 0 AND 12),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (department_id, academic_year, academic_section_id)
);

CREATE INDEX IF NOT EXISTS section_other_away_blocks_scope_idx
  ON section_other_away_blocks(department_id, academic_year);
