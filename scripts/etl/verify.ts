// ETL ONLY. Uses direct Postgres connection (DATABASE_URL_DIRECT, port 5432).
// Application code uses DATABASE_URL (pooler).
//
// Step 5b verification — runs the moment-of-truth spatial query and a battery
// of sanity checks. Fails loudly (exit 1) if the Imogene/GMUG ST_Intersects
// test returns zero rows, or if any geom column is non-4326, or if any table
// has invalid geometries we missed.

import postgres from "postgres";
import {
  intersectSurfaceManagement,
  type GeoJsonLineString,
} from "../../src/lib/gis/intersect";

const SPATIAL_TABLES = [
  "padus",
  "surface_management_agency",
  "usfs_road_mvum",
  "usfs_trail_mvum",
  "usfs_wilderness",
  "tribal_lar",
  "poi_library",
] as const;

type SpatialTable = (typeof SPATIAL_TABLES)[number];

const GEOM_COLUMN: Record<SpatialTable, string> = {
  padus: "geom",
  surface_management_agency: "geom",
  usfs_road_mvum: "geom",
  usfs_trail_mvum: "geom",
  usfs_wilderness: "geom",
  tribal_lar: "geom",
  poi_library: "centerline",
};

interface TableStats {
  table: SpatialTable;
  rows: number;
  srid: number;
  invalidGeoms: number;
  /**
   * Documented skip count: rows fixInvalidGeoms intentionally leaves invalid
   * because their ST_NPoints exceeds the 50000 threshold (see fixInvalidGeoms
   * in load-all.ts). actual invalid should equal this exactly.
   */
  expectedInvalid: number;
  extent: string;
}

async function statsFor(sql: postgres.Sql, table: SpatialTable): Promise<TableStats> {
  const geomCol = GEOM_COLUMN[table];
  const tbl = sql(table);
  const col = sql(geomCol);

  const rowsRes = await sql<{ n: string }[]>`SELECT COUNT(*)::bigint AS n FROM ${tbl}`;
  const rows = Number(rowsRes[0].n);

  // Find_SRID takes string LITERALS (not identifiers) for schema/table/column.
  const sridRes = await sql<{ srid: number }[]>`
    SELECT Find_SRID('public', ${table}, ${geomCol}) AS srid
  `;
  const srid = Number(sridRes[0].srid);

  const invalidRes = await sql<{ n: string }[]>`
    SELECT COUNT(*)::bigint AS n FROM ${tbl} WHERE NOT ST_IsValid(${col})
  `;
  const invalidGeoms = Number(invalidRes[0].n);

  // Mirror fixInvalidGeoms's skip predicate (load-all.ts): rows whose geometry
  // exceeds 50000 vertices are intentionally left invalid because ST_MakeValid
  // on them trips Supabase's per-statement resource limit.
  const expectedRes = await sql<{ n: string }[]>`
    SELECT COUNT(*)::bigint AS n FROM ${tbl}
     WHERE NOT ST_IsValid(${col}) AND ST_NPoints(${col}) >= 50000
  `;
  const expectedInvalid = Number(expectedRes[0].n);

  const extentRes = await sql<{ extent: string }[]>`
    SELECT COALESCE(ST_Extent(${col})::text, 'EMPTY') AS extent FROM ${tbl}
  `;
  const extent = String(extentRes[0].extent);

  return { table, rows, srid, invalidGeoms, expectedInvalid, extent };
}

async function topManagingAgencies(
  sql: postgres.Sql,
  limit = 10,
): Promise<Array<{ mang_name: string | null; n: number }>> {
  const rows = await sql<{ mang_name: string | null; n: string }[]>`
    SELECT mang_name, COUNT(*)::bigint AS n
    FROM surface_management_agency
    GROUP BY mang_name
    ORDER BY n DESC
    LIMIT ${limit}
  `;
  return rows.map((r) => ({ mang_name: r.mang_name, n: Number(r.n) }));
}

async function poiByFeatureType(
  sql: postgres.Sql,
): Promise<Array<{ feature_type: string | null; n: number }>> {
  const rows = await sql<{ feature_type: string | null; n: string }[]>`
    SELECT feature_type, COUNT(*)::bigint AS n
    FROM poi_library
    GROUP BY feature_type
    ORDER BY n DESC
  `;
  return rows.map((r) => ({ feature_type: r.feature_type, n: Number(r.n) }));
}

interface ImogeneRow {
  poi_name: string;
  mang_name: string | null;
  unit_nm: string | null;
  overlap_miles: number;
}

// Driven through the shared module (src/lib/gis/intersect.ts) so verify.ts
// and the /api/intersect route handler exercise byte-identical SQL. The
// only conversion is fetching the poi_library centerline as GeoJSON via
// ST_AsGeoJSON; the precision-check script in this directory confirmed the
// roundtrip is lossless to 6+ decimals for this geometry.
async function imogeneIntersect(sql: postgres.Sql): Promise<ImogeneRow[]> {
  const geojsonRows = await sql<{ geojson: string }[]>`
    SELECT ST_AsGeoJSON(centerline) AS geojson
    FROM poi_library
    WHERE name = 'Imogene Pass'
  `;
  if (geojsonRows.length === 0) return [];
  const lineString = JSON.parse(geojsonRows[0].geojson) as GeoJsonLineString;
  const segments = await intersectSurfaceManagement(sql, lineString);
  return segments.map((s) => ({ poi_name: "Imogene Pass", ...s }));
}

async function tribalLarFourCorners(sql: postgres.Sql): Promise<number> {
  const rows = await sql<{ n: string }[]>`
    SELECT COUNT(*)::bigint AS n
    FROM tribal_lar
    WHERE ST_Intersects(
      geom,
      ST_MakeEnvelope(-110.0, 36.5, -109.0, 37.5, 4326)
    )
  `;
  return Number(rows[0].n);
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

  let exitCode = 0;
  try {
    console.log("=== Spatial table inventory ===");
    console.log(
      "table".padEnd(30) +
        "rows".padEnd(10) +
        "srid".padEnd(8) +
        "inv/exp".padEnd(10) +
        "extent",
    );
    console.log("-".repeat(110));
    const stats: TableStats[] = [];
    for (const t of SPATIAL_TABLES) {
      const s = await statsFor(sql, t);
      stats.push(s);
      console.log(
        s.table.padEnd(30) +
          String(s.rows).padEnd(10) +
          String(s.srid).padEnd(8) +
          `${s.invalidGeoms}/${s.expectedInvalid}`.padEnd(10) +
          (s.extent.length > 60 ? s.extent.slice(0, 60) + "…" : s.extent),
      );
    }

    // Validation: every table must be SRID 4326 and have > 0 rows. Invalid
    // geometries must match the documented skip count from fixInvalidGeoms
    // (rows with ST_NPoints >= 50000 are intentionally left invalid).
    for (const s of stats) {
      if (s.rows === 0) {
        console.error(`  [FAIL] ${s.table}: 0 rows`);
        exitCode = 1;
      }
      if (s.srid !== 4326) {
        console.error(`  [FAIL] ${s.table}: SRID is ${s.srid}, expected 4326`);
        exitCode = 1;
      }
      if (s.invalidGeoms > s.expectedInvalid) {
        console.error(
          `  [FAIL] ${s.table}: ${s.invalidGeoms} invalid geometries, expected at most ${s.expectedInvalid} (rows with ST_NPoints >= 50000)`,
        );
        exitCode = 1;
      } else if (s.invalidGeoms < s.expectedInvalid) {
        console.warn(
          `  [WARN] ${s.table}: ${s.invalidGeoms} invalid < expected ${s.expectedInvalid} (fewer skipped than the documented threshold predicts — threshold or data changed?)`,
        );
      } else if (s.invalidGeoms > 0) {
        console.log(
          `  [PASS] ${s.table}: ${s.invalidGeoms} invalid (all >= 50000 ST_NPoints, documented skip)`,
        );
      }
    }

    console.log("\n=== surface_management_agency: top 10 managing agencies ===");
    const top = await topManagingAgencies(sql);
    for (const r of top) {
      console.log(`  ${String(r.n).padStart(8)}  ${r.mang_name ?? "(NULL)"}`);
    }

    console.log("\n=== poi_library by feature_type ===");
    const poiBreakdown = await poiByFeatureType(sql);
    for (const r of poiBreakdown) {
      console.log(`  ${String(r.n).padStart(4)}  ${r.feature_type ?? "(NULL)"}`);
    }

    console.log("\n=== MOMENT OF TRUTH: Imogene Pass ⨯ Surface Management Agency ===");
    const imogene = await imogeneIntersect(sql);
    if (imogene.length === 0) {
      console.error(
        "  [FAIL] Imogene Pass intersected NO surface_management_agency polygons. " +
          "Spatial stack is broken — debug before pushing forward.",
      );
      exitCode = 1;
    } else {
      console.log(
        "poi_name".padEnd(18) +
          "overlap_mi".padEnd(12) +
          "mang_name".padEnd(40) +
          "unit_nm",
      );
      console.log("-".repeat(110));
      for (const r of imogene) {
        console.log(
          r.poi_name.padEnd(18) +
            r.overlap_miles.toFixed(2).padEnd(12) +
            (r.mang_name ?? "(NULL)").padEnd(40) +
            (r.unit_nm ?? "(NULL)"),
        );
      }
      // PAD-US stores mang_name as agency codes (e.g. "USFS", "BLM") rather
      // than long-form names, so accept either spelling for Forest Service.
      const usfsHit = imogene.find(
        (r) =>
          (r.mang_name ?? "").match(/(forest service|^usfs$)/i) &&
          (r.unit_nm ?? "").match(/grand mesa|uncompahgre|gunnison|GMUG/i),
      );
      if (!usfsHit) {
        console.warn(
          "  [WARN] No row matched both Forest Service mang_name AND a GMUG unit_nm; " +
            "the intersect works but agency/unit naming may differ from the test pattern.",
        );
        // Don't fail — naming variations are OK as long as we got rows.
      } else {
        console.log(
          `\n  [PASS] Imogene Pass intersects ${usfsHit.unit_nm} (${usfsHit.mang_name})`,
        );
      }
    }

    console.log("\n=== Tribal LAR sanity (Four Corners bbox) ===");
    const tribalCount = await tribalLarFourCorners(sql);
    console.log(`  ${tribalCount} tribal_lar feature(s) intersect bbox(-110, 36.5, -109, 37.5)`);
    if (tribalCount === 0) {
      console.error(
        "  [FAIL] Tribal LAR has zero features in the Four Corners bbox — Navajo / Ute Mountain Ute should be present.",
      );
      exitCode = 1;
    } else {
      console.log(`  [PASS] Tribal lockout layer is queryable.`);
    }
  } finally {
    await sql.end({ timeout: 5 });
  }

  if (exitCode !== 0) {
    console.error(`\nverify FAILED — exit ${exitCode}`);
    process.exit(exitCode);
  }
  console.log("\nverify PASSED");
}

if (!process.env.VITEST) {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("FAILED:", msg);
    process.exit(1);
  });
}
