-- 0002_core_tables.sql
-- Core domain tables for the gateway: trips, files, agency_units, rules_versions, notifications.

CREATE TABLE IF NOT EXISTS trips (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  status            text NOT NULL DEFAULT 'draft'
                    CHECK (status IN (
                      'draft','intake','geocoding','jurisdictions','rules',
                      'verifying','complete','tribal_lockout','wilderness_intersect',
                      'blocked','error'
                    )),
  tier              text NOT NULL DEFAULT 'free'
                    CHECK (tier IN ('free','pro','outfitter')),
  source            text,
  profile           jsonb,
  route             jsonb,
  jurisdictions     jsonb,
  matrix            jsonb,
  deadlines         jsonb,
  rules_version     text,
  blocked_reason    text,
  manus_project_id  text,
  user_email        text,
  stripe_session_id text
);

CREATE TABLE IF NOT EXISTS files (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  trip_id       uuid REFERENCES trips(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  filename      text NOT NULL,
  content_type  text NOT NULL,
  size_bytes    bigint NOT NULL,
  storage_path  text NOT NULL,
  sha256        text NOT NULL,
  metadata      jsonb DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS agency_units (
  code            text PRIMARY KEY,
  name            text NOT NULL,
  agency          text NOT NULL CHECK (agency IN
                  ('BLM','USFS','NPS','STATE_PARK','COUNTY','CITY','TRIBAL')),
  parent_code     text REFERENCES agency_units(code),
  state           text,
  contact_email   text,
  contact_phone   text,
  contact_address text,
  raptor_url      text,
  hours           text,
  notes           text,
  last_verified   date
);

CREATE TABLE IF NOT EXISTS rules_versions (
  version     text PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  content     jsonb NOT NULL,
  reciprocity jsonb NOT NULL DEFAULT '{}'::jsonb,
  active      boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS notifications (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  trip_id     uuid REFERENCES trips(id) ON DELETE CASCADE,
  trigger_at  timestamptz NOT NULL,
  channel     text NOT NULL CHECK (channel IN ('email','sms','push')),
  subject     text NOT NULL,
  body        text NOT NULL,
  row_id      int,
  sent_at     timestamptz,
  status      text NOT NULL DEFAULT 'scheduled'
              CHECK (status IN ('scheduled','sent','failed','cancelled')),
  error       text
);

-- Indexes
CREATE INDEX IF NOT EXISTS trips_status_idx            ON trips (status);
CREATE INDEX IF NOT EXISTS trips_tier_idx              ON trips (tier);
CREATE INDEX IF NOT EXISTS trips_created_at_desc_idx   ON trips (created_at DESC);
CREATE INDEX IF NOT EXISTS files_trip_id_idx           ON files (trip_id);
CREATE INDEX IF NOT EXISTS notifications_trip_id_idx   ON notifications (trip_id);
CREATE INDEX IF NOT EXISTS notifications_scheduled_idx ON notifications (trigger_at)
  WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS agency_units_agency_idx     ON agency_units (agency);
CREATE INDEX IF NOT EXISTS agency_units_state_idx      ON agency_units (state);

-- Reusable updated_at trigger function (keeps updated_at fresh on UPDATE).
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trips_set_updated_at ON trips;
CREATE TRIGGER trips_set_updated_at
  BEFORE UPDATE ON trips
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();
