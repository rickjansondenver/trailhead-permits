// ETL ONLY. Uses direct Postgres connection (DATABASE_URL_DIRECT, port 5432).
// Application code uses DATABASE_URL (pooler).
//
// Seed the poi_library table from the v1.0 build kit Section 5 spec.
// Idempotent: ON CONFLICT (lower(name)) DO UPDATE re-applies the source-of-truth
// values on every run. Migration 0007 added the unique index that makes this work.

import postgres from "postgres";

interface PoiSpec {
  name: string;
  feature_type: string;
  state: string | null;
  length_miles: number | null;
  elevation_ft: number | null;
  direction: string | null;
  difficulty: string | null;
  seasonal_open_avg: string | null;   // "MM-DD"
  seasonal_close_avg: string | null;  // "MM-DD"
  notes: string | null;
  centerline: string;                  // WKT LINESTRING in EPSG:4326 (lon lat)
}

// Approximate centerlines from the build kit. Coordinates are lon lat (WGS84).
// Refined geometries come later from the actual road/trail layers via spatial join.
export const POIS: readonly PoiSpec[] = [
  {
    name: "Imogene Pass",
    feature_type: "pass",
    state: "CO",
    length_miles: 17.3,
    elevation_ft: 13114,
    direction: "two-way",
    difficulty: "advanced",
    seasonal_open_avg: "06-30",
    seasonal_close_avg: "10-15",
    notes: "FSR 869: Telluride → summit (~13,114 ft) → Ouray.",
    centerline: "LINESTRING(-107.812 37.937, -107.671 38.022)",
  },
  {
    name: "Ophir Pass",
    feature_type: "pass",
    state: "CO",
    length_miles: 9.8,
    elevation_ft: 11789,
    direction: "two-way",
    difficulty: "intermediate",
    seasonal_open_avg: "06-15",
    seasonal_close_avg: "10-31",
    notes: "FSR 630. East side intermediate, west side advanced.",
    centerline: "LINESTRING(-107.814 37.838, -107.683 37.864)",
  },
  {
    name: "Black Bear Pass",
    feature_type: "pass",
    state: "CO",
    length_miles: null,
    elevation_ft: null,
    direction: "one-way",
    difficulty: "expert",
    seasonal_open_avg: "07-04",
    seasonal_close_avg: "09-30",
    notes: "Red Mountain Pass → Telluride descent only.",
    centerline: "LINESTRING(-107.673 37.901, -107.752 37.937)",
  },
  {
    name: "Last Dollar Road",
    feature_type: "road",
    state: "CO",
    length_miles: 21,
    elevation_ft: null,
    direction: "two-way",
    difficulty: "intermediate",
    seasonal_open_avg: "05-15",
    seasonal_close_avg: "11-15",
    notes: "CR 58P.",
    centerline: "LINESTRING(-107.892 37.964, -107.901 38.067)",
  },
  {
    name: "Rimrocker Trail",
    feature_type: "trail",
    state: "CO/UT",
    length_miles: 160,
    elevation_ft: null,
    direction: "two-way",
    difficulty: "advanced",
    seasonal_open_avg: "05-15",
    seasonal_close_avg: "11-01",
    notes: "Multi-state CO/UT: Shavano TH (CO) → Moab (UT).",
    centerline:
      "LINESTRING(-108.022 38.428, -108.522 38.351, -108.755 38.367, -109.235 38.490, -109.422 38.547, -109.549 38.573)",
  },
  {
    name: "White Rim Road",
    feature_type: "road",
    state: "UT",
    length_miles: 100,
    elevation_ft: null,
    direction: "one-way",
    difficulty: "intermediate",
    seasonal_open_avg: "03-01",
    seasonal_close_avg: "11-30",
    notes:
      "NPS Canyonlands loop. Day-use permit required; max 3 vehicles per group.",
    centerline:
      "LINESTRING(-109.821 38.461, -109.857 38.318, -109.792 38.246, -109.738 38.327, -109.821 38.461)",
  },
];

export interface SeedStats {
  inserted: number;
  updated: number;
}

/**
 * Upsert each POI by lower(name). Returns counts of insert vs update.
 * Relies on the UNIQUE index `poi_library_name_lower_uidx` (migration 0007).
 */
export async function seedPoiLibrary(sql: postgres.Sql): Promise<SeedStats> {
  let inserted = 0;
  let updated = 0;
  for (const p of POIS) {
    // xmax = 0 on freshly-inserted rows (postgres trick to detect insert vs update).
    const r = await sql<{ xmax: string }[]>`
      INSERT INTO poi_library (
        name, feature_type, state, length_miles, elevation_ft,
        direction, difficulty, seasonal_open_avg, seasonal_close_avg,
        notes, centerline
      ) VALUES (
        ${p.name}, ${p.feature_type}, ${p.state}, ${p.length_miles}, ${p.elevation_ft},
        ${p.direction}, ${p.difficulty}, ${p.seasonal_open_avg}, ${p.seasonal_close_avg},
        ${p.notes},
        ST_GeomFromText(${p.centerline}, 4326)
      )
      ON CONFLICT (lower(name)) DO UPDATE SET
        feature_type       = EXCLUDED.feature_type,
        state              = EXCLUDED.state,
        length_miles       = EXCLUDED.length_miles,
        elevation_ft       = EXCLUDED.elevation_ft,
        direction          = EXCLUDED.direction,
        difficulty         = EXCLUDED.difficulty,
        seasonal_open_avg  = EXCLUDED.seasonal_open_avg,
        seasonal_close_avg = EXCLUDED.seasonal_close_avg,
        notes              = EXCLUDED.notes,
        centerline         = EXCLUDED.centerline
      RETURNING xmax::text
    `;
    if (r.length > 0 && r[0].xmax === "0") inserted++;
    else updated++;
  }
  return { inserted, updated };
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL_DIRECT;
  if (!databaseUrl) {
    console.error(
      "DATABASE_URL_DIRECT is not set. ETL scripts use the direct Postgres " +
        "connection, not the pooler.",
    );
    process.exit(1);
  }
  // See load-all.ts for the rationale on idle_timeout + libpq
  // statement_timeout=0 working together.
  const sql = postgres(databaseUrl, {
    prepare: false,
    max: 1,
    idle_timeout: 5,
    onnotice: () => {},
    connection: { options: "-c statement_timeout=0" },
  });
  try {
    const stats = await seedPoiLibrary(sql);
    console.log(
      `seed-poi-library: inserted=${stats.inserted} updated=${stats.updated} ` +
      `(${POIS.length} total)`,
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (!process.env.VITEST && import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("FAILED:", msg);
    process.exit(1);
  });
}
