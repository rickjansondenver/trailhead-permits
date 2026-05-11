-- 0006_sma_rename_and_extend.sql
-- BLM SMA was originally a separate ETL source. After 5a we discovered the BLM
-- cached service can't materialize the all-agencies bbox query at scale, so we
-- now derive Surface Management Agency from PAD-US in 5b. Rename the table to
-- reflect that, drop the BLM-specific columns, and add the richer PAD-US column
-- set we'll be loading.

ALTER TABLE blm_sma RENAME TO surface_management_agency;

DROP INDEX IF EXISTS blm_sma_geom_gix;
CREATE INDEX IF NOT EXISTS surface_management_agency_geom_gix
  ON surface_management_agency USING GIST (geom);

-- Drop the BLM-only columns; we won't be populating them.
ALTER TABLE surface_management_agency DROP COLUMN IF EXISTS admin_unit;
ALTER TABLE surface_management_agency DROP COLUMN IF EXISTS admin_name;
ALTER TABLE surface_management_agency DROP COLUMN IF EXISTS admin_st;
ALTER TABLE surface_management_agency DROP COLUMN IF EXISTS parent_name;

-- PAD-US schema columns (matches what we'll extract via ogr2ogr -sql in 5b).
ALTER TABLE surface_management_agency ADD COLUMN IF NOT EXISTS mang_name text;  -- managing agency full name
ALTER TABLE surface_management_agency ADD COLUMN IF NOT EXISTS mang_type text;  -- agency type code (FED/STAT/LOC/TRIB/JNT)
ALTER TABLE surface_management_agency ADD COLUMN IF NOT EXISTS own_name  text;  -- ownership name
ALTER TABLE surface_management_agency ADD COLUMN IF NOT EXISTS own_type  text;
ALTER TABLE surface_management_agency ADD COLUMN IF NOT EXISTS loc_nm    text;  -- local/site name
ALTER TABLE surface_management_agency ADD COLUMN IF NOT EXISTS unit_nm   text;  -- unit name (e.g. forest name)
ALTER TABLE surface_management_agency ADD COLUMN IF NOT EXISTS gap_sts   text;  -- GAP status code
ALTER TABLE surface_management_agency ADD COLUMN IF NOT EXISTS iucn_cat  text;  -- IUCN category
ALTER TABLE surface_management_agency ADD COLUMN IF NOT EXISTS des_tp    text;  -- designation type
ALTER TABLE surface_management_agency ADD COLUMN IF NOT EXISTS state_nm  text;

CREATE INDEX IF NOT EXISTS surface_management_agency_mang_name_lower_idx
  ON surface_management_agency (lower(mang_name));
CREATE INDEX IF NOT EXISTS surface_management_agency_state_nm_idx
  ON surface_management_agency (state_nm);
