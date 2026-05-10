-- 0004_seed_agency_units.sql
-- Seed agency_units for the Telluride <-> Moab corridor.
-- Idempotent: ON CONFLICT DO UPDATE refreshes name/agency/parent/state/phone/notes/last_verified.
-- Names are canonical agency long-form titles; codes are the stable join keys used elsewhere.
-- NOTE: STATE-CO-PATROL is intentionally tagged agency='COUNTY' per spec; the Colorado State
-- Patrol regional dispatch is modeled as a county-tier emergency contact, not a STATE_PARK.

INSERT INTO agency_units
  (code, name, agency, parent_code, state, contact_phone, notes, last_verified)
VALUES
  ('BLM-MOAB-FO',           'BLM Moab Field Office',                                'BLM',         NULL,                'UT', '435-259-2100', NULL,                                CURRENT_DATE),
  ('BLM-UNCOMPAHGRE-FO',    'BLM Uncompahgre Field Office',                         'BLM',         NULL,                'CO', NULL,           NULL,                                CURRENT_DATE),
  ('BLM-GRAND-JCT-FO',      'BLM Grand Junction Field Office',                      'BLM',         NULL,                'CO', NULL,           NULL,                                CURRENT_DATE),
  ('USFS-R02-GMUG',         'Grand Mesa, Uncompahgre and Gunnison National Forests','USFS',        NULL,                'CO', NULL,           NULL,                                CURRENT_DATE),
  ('USFS-R02-GMUG-NORWOOD', 'GMUG NF -- Norwood Ranger District',                   'USFS',        'USFS-R02-GMUG',     'CO', NULL,           NULL,                                CURRENT_DATE),
  ('USFS-R02-GMUG-OURAY',   'GMUG NF -- Ouray Ranger District',                     'USFS',        'USFS-R02-GMUG',     'CO', NULL,           NULL,                                CURRENT_DATE),
  ('USFS-R04-MTI-LASAL',    'Manti-La Sal National Forest',                         'USFS',        NULL,                'UT', NULL,           NULL,                                CURRENT_DATE),
  ('USFS-R02-SJN',          'San Juan National Forest',                             'USFS',        NULL,                'CO', NULL,           NULL,                                CURRENT_DATE),
  ('NPS-CANY',              'Canyonlands National Park',                            'NPS',         NULL,                'UT', NULL,           NULL,                                CURRENT_DATE),
  ('COUNTY-CO-SAN-MIGUEL',  'San Miguel County, CO',                                'COUNTY',      NULL,                'CO', '970-327-4835', NULL,                                CURRENT_DATE),
  ('COUNTY-CO-OURAY',       'Ouray County, CO',                                     'COUNTY',      NULL,                'CO', '970-325-7272', NULL,                                CURRENT_DATE),
  ('COUNTY-CO-MONTROSE',    'Montrose County, CO',                                  'COUNTY',      NULL,                'CO', NULL,           NULL,                                CURRENT_DATE),
  ('COUNTY-UT-GRAND',       'Grand County, UT',                                     'COUNTY',      NULL,                'UT', NULL,           NULL,                                CURRENT_DATE),
  ('COUNTY-UT-SAN-JUAN',    'San Juan County, UT',                                  'COUNTY',      NULL,                'UT', NULL,           NULL,                                CURRENT_DATE),
  ('STATE-CO-CPW',          'Colorado Parks and Wildlife',                          'STATE_PARK',  NULL,                'CO', NULL,           NULL,                                CURRENT_DATE),
  ('STATE-UT-OHV',          'Utah State Parks -- OHV Program',                      'STATE_PARK',  NULL,                'UT', NULL,           NULL,                                CURRENT_DATE),
  ('STATE-CO-PATROL',       'Colorado State Patrol (regional dispatch)',            'COUNTY',      NULL,                'CO', '970-824-6501', 'Regional dispatch -- emergency contact', CURRENT_DATE)
ON CONFLICT (code) DO UPDATE SET
  name          = EXCLUDED.name,
  agency        = EXCLUDED.agency,
  parent_code   = EXCLUDED.parent_code,
  state         = EXCLUDED.state,
  contact_phone = EXCLUDED.contact_phone,
  notes         = EXCLUDED.notes,
  last_verified = EXCLUDED.last_verified;
