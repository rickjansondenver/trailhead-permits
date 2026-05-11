import { describe, it, expect, afterAll } from "vitest";
import { sql } from "./sql";

const hasDb = !!process.env.DATABASE_URL;

const SEEDED_AGENCY_CODES = [
  "BLM-MOAB-FO",
  "BLM-UNCOMPAHGRE-FO",
  "BLM-GRAND-JCT-FO",
  "USFS-R02-GMUG",
  "USFS-R02-GMUG-NORWOOD",
  "USFS-R02-GMUG-OURAY",
  "USFS-R04-MTI-LASAL",
  "USFS-R02-SJN",
  "NPS-CANY",
  "COUNTY-CO-SAN-MIGUEL",
  "COUNTY-CO-OURAY",
  "COUNTY-CO-MONTROSE",
  "COUNTY-UT-GRAND",
  "COUNTY-UT-SAN-JUAN",
  "STATE-CO-CPW",
  "STATE-UT-OHV",
  "STATE-CO-PATROL",
];

const TABLE_COLUMNS: Record<string, string[]> = {
  trips: [
    "id", "created_at", "updated_at", "status", "tier", "source",
    "profile", "route", "jurisdictions", "matrix", "deadlines",
    "rules_version", "blocked_reason", "manus_project_id",
    "user_email", "stripe_session_id",
  ],
  files: [
    "id", "trip_id", "created_at", "filename", "content_type",
    "size_bytes", "storage_path", "sha256", "metadata",
  ],
  agency_units: [
    "code", "name", "agency", "parent_code", "state",
    "contact_email", "contact_phone", "contact_address",
    "raptor_url", "hours", "notes", "last_verified",
  ],
  rules_versions: ["version", "created_at", "content", "reciprocity", "active"],
  notifications: [
    "id", "trip_id", "trigger_at", "channel", "subject", "body",
    "row_id", "sent_at", "status", "error",
  ],
};

const SPATIAL_COLUMNS: Array<{ table: string; column: string; type: string }> = [
  { table: "padus",                     column: "geom",       type: "MULTIPOLYGON" },
  { table: "surface_management_agency", column: "geom",       type: "MULTIPOLYGON" },
  { table: "usfs_road_mvum",            column: "geom",       type: "MULTILINESTRING" },
  { table: "usfs_trail_mvum", column: "geom",       type: "MULTILINESTRING" },
  { table: "usfs_wilderness", column: "geom",       type: "MULTIPOLYGON" },
  { table: "tribal_lar",      column: "geom",       type: "MULTIPOLYGON" },
  { table: "poi_library",     column: "centerline", type: "LINESTRING" },
];

const EXPECTED_INDEXES = [
  // 0002 — core tables
  "trips_status_idx",
  "trips_tier_idx",
  "trips_created_at_desc_idx",
  "files_trip_id_idx",
  "agency_units_agency_idx",
  "agency_units_state_idx",
  "notifications_trip_id_idx",
  "notifications_scheduled_idx",
  // 0003 — spatial layers
  "padus_geom_gix",
  "surface_management_agency_geom_gix",
  "usfs_road_mvum_geom_gix",
  "usfs_trail_mvum_geom_gix",
  "usfs_wilderness_geom_gix",
  "tribal_lar_geom_gix",
  "poi_library_centerline_gix",
  "poi_library_name_lower_uidx",
];

describe.skipIf(!hasDb)("database schema", () => {
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("has all core tables present in the public schema", async () => {
    const expected = Object.keys(TABLE_COLUMNS);
    const rows = await sql<{ table_name: string }[]>`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY(${expected})
    `;
    expect(rows.map((r) => r.table_name).sort()).toEqual(expected.sort());
  });

  it.each(Object.entries(TABLE_COLUMNS))(
    "%s has the expected columns",
    async (table, expected) => {
      const rows = await sql<{ column_name: string }[]>`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${table}
      `;
      const actual = rows.map((r) => r.column_name);
      for (const col of expected) {
        expect(actual, `${table}.${col} should exist`).toContain(col);
      }
    },
  );

  it("has all 17 seeded agency_units rows", async () => {
    const rows = await sql<{ code: string }[]>`
      SELECT code FROM agency_units WHERE code = ANY(${SEEDED_AGENCY_CODES})
    `;
    expect(rows.map((r) => r.code).sort()).toEqual([...SEEDED_AGENCY_CODES].sort());
  });

  it("PostGIS columns have correct geometry type and SRID 4326", async () => {
    const rows = await sql<{
      f_table_name: string;
      f_geometry_column: string;
      type: string;
      srid: number;
    }[]>`
      SELECT f_table_name, f_geometry_column, type, srid
      FROM geometry_columns
      WHERE f_table_schema = 'public'
    `;
    for (const exp of SPATIAL_COLUMNS) {
      const found = rows.find(
        (r) => r.f_table_name === exp.table && r.f_geometry_column === exp.column,
      );
      expect(found, `${exp.table}.${exp.column} should be registered in geometry_columns`).toBeDefined();
      expect(found!.type).toBe(exp.type);
      expect(Number(found!.srid)).toBe(4326);
    }
  });

  it("all expected named indexes exist", async () => {
    const rows = await sql<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
    `;
    const present = new Set(rows.map((r) => r.indexname));
    for (const idx of EXPECTED_INDEXES) {
      expect(present.has(idx), `index ${idx} should exist`).toBe(true);
    }
  });
});
