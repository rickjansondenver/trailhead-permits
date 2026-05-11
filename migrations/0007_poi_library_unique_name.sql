-- 0007_poi_library_unique_name.sql
-- Migration 0003 created a non-unique btree index on lower(poi_library.name).
-- The seed script needs ON CONFLICT (lower(name)) DO UPDATE for idempotent
-- re-seeds, which requires a UNIQUE index. Replace the non-unique index.

DROP INDEX IF EXISTS poi_library_name_lower_idx;
CREATE UNIQUE INDEX IF NOT EXISTS poi_library_name_lower_uidx
  ON poi_library (lower(name));
