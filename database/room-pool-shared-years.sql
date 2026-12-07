-- A classroom may be assigned to more than one year pool.
ALTER TABLE room_year_pools
  DROP CONSTRAINT IF EXISTS room_year_pools_classroom_id_key;

