-- 0001_init_extensions.sql
--
-- Required Postgres extensions for Trailhead Permits.
--   postgis    -- Spatial geometry types and operators (route intersections, jurisdiction lookups).
--   pg_trgm    -- Trigram fuzzy matching (poi_library and agency_units name search).
--   uuid-ossp  -- uuid_generate_v4() used by core PK defaults (chose uuid-ossp over pgcrypto for consistency).

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
