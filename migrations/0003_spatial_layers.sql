-- 0003_spatial_layers.sql
-- Empty placeholder tables for spatial layers. Populated by ETL in Step 5
-- (PAD-US, BLM SMA, USFS MVUM roads/trails, USFS Wilderness, BIA tribal LAR, internal POI library).
-- All geometries are SRID 4326 (WGS84) — reprojection happens upstream in the ETL.

CREATE TABLE IF NOT EXISTS padus (
  id         bigserial PRIMARY KEY,
  unit_nm    text,
  mang_name  text,
  mang_type  text,
  des_tp     text,
  gap_sts    text,
  iucn_cat   text,
  state_nm   text,
  geom       geometry(MultiPolygon, 4326)
);
CREATE INDEX IF NOT EXISTS padus_geom_gix ON padus USING GIST (geom);

CREATE TABLE IF NOT EXISTS blm_sma (
  id          bigserial PRIMARY KEY,
  admin_unit  text,
  admin_name  text,
  admin_st    text,
  parent_name text,
  geom        geometry(MultiPolygon, 4326)
);
CREATE INDEX IF NOT EXISTS blm_sma_geom_gix ON blm_sma USING GIST (geom);

CREATE TABLE IF NOT EXISTS usfs_road_mvum (
  id            bigserial PRIMARY KEY,
  forest_name   text,
  district_name text,
  route_id      text,
  route_name    text,
  vehicle_class text,
  seasonal      text,
  symbol_name   text,
  geom          geometry(MultiLineString, 4326)
);
CREATE INDEX IF NOT EXISTS usfs_road_mvum_geom_gix ON usfs_road_mvum USING GIST (geom);

CREATE TABLE IF NOT EXISTS usfs_trail_mvum (
  id            bigserial PRIMARY KEY,
  forest_name   text,
  district_name text,
  trail_no      text,
  trail_name    text,
  trail_class   text,
  vehicle_class text,
  seasonal      text,
  geom          geometry(MultiLineString, 4326)
);
CREATE INDEX IF NOT EXISTS usfs_trail_mvum_geom_gix ON usfs_trail_mvum USING GIST (geom);

CREATE TABLE IF NOT EXISTS usfs_wilderness (
  id               bigserial PRIMARY KEY,
  wilderness_name  text,
  state            text,
  designation_year int,
  geom             geometry(MultiPolygon, 4326)
);
CREATE INDEX IF NOT EXISTS usfs_wilderness_geom_gix ON usfs_wilderness USING GIST (geom);

CREATE TABLE IF NOT EXISTS tribal_lar (
  id         bigserial PRIMARY KEY,
  tribe_name text,
  lar_name   text,
  state      text,
  geom       geometry(MultiPolygon, 4326)
);
CREATE INDEX IF NOT EXISTS tribal_lar_geom_gix ON tribal_lar USING GIST (geom);

CREATE TABLE IF NOT EXISTS poi_library (
  id                 bigserial PRIMARY KEY,
  name               text NOT NULL,
  aliases            text[],
  feature_type       text NOT NULL,
  state              text,
  length_miles       numeric,
  elevation_ft       int,
  direction          text,
  difficulty         text,
  seasonal_open_avg  text,
  seasonal_close_avg text,
  notes              text,
  centerline         geometry(LineString, 4326)
);
CREATE INDEX IF NOT EXISTS poi_library_centerline_gix ON poi_library USING GIST (centerline);
CREATE INDEX IF NOT EXISTS poi_library_name_lower_idx ON poi_library (lower(name));
