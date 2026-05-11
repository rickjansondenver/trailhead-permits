// ETL ONLY. Uses direct Postgres connection (DATABASE_URL_DIRECT, port 5432)
// for bulk COPY. Application code (Next.js, gateway routes) uses DATABASE_URL
// (Supabase transaction pooler, port 6543). Do NOT switch API code to the
// direct URL — it does not scale to serverless connection patterns.
//
// Step 5b: load all five raw spatial sources into PostGIS, plus derive
// surface_management_agency from PAD-US, plus seed the POI library.
//
// Each spatial loader runs in three phases, each phase owning its own
// short-lived postgres-js connection (see withSql below for why):
//
//   Phase 1 — sql open → rowCount + DROP INDEX + TRUNCATE → sql close
//   Phase 2 — ogr2ogr subprocess (its own libpq connection, independent)
//   Phase 3 — sql open → ST_MakeValid + CREATE INDEX + ANALYZE + rowCount → sql close
//
// The phase 2 subprocess takes minutes; if we held a postgres-js socket
// across it, an intermediary in front of Supabase resets the idle
// connection and the phase 3 query fails with ECONNRESET. Opening a fresh
// connection for phase 3 sidesteps that.
//
// Flags:
//   --only=<id>[,<id>...]   only run these loader IDs

import path from "node:path";
import postgres from "postgres";
import { runOgr2Ogr } from "./lib";
import { seedPoiLibrary } from "./seed-poi-library";

const RAW_DIR = "data/raw";
const PADUS_GDB = path.join(
  RAW_DIR,
  "padus/PADUS4_0Geodatabase/PADUS4_0_Geodatabase.gdb",
);
const PADUS_LAYER =
  "PADUS4_0Combined_Proclamation_Marine_Fee_Designation_Easement";

// CO+UT roughed-out bounding box in WGS84 (lng,lat order; matches sources.ts).
const CO_UT_BBOX = ["-113.0", "36.5", "-101.5", "41.5"];

// Same bbox pre-projected to PAD-US's source SRS (USA Contiguous Albers EAC,
// numerically identical to EPSG:5070 — verified 2026-05-10 via gdaltransform:
// both project the four WGS84 corners to the same metre values to 8 decimal
// places). Padded ±5000 m so the spatial filter doesn't drop edge features.
// The strict trim happens later via -clipdst in WGS84 after -t_srs.
//
// Why a static constant: ogr2ogr's -spat_srs is incompatible with -sql in
// ogr2ogr 3.x, and we need -sql for our column renaming. Pre-projecting the
// bbox sidesteps the limitation.
//
// If CO_UT_BBOX changes, recompute with:
//   for pt in "-113.0 36.5" "-101.5 36.5" "-101.5 41.5" "-113.0 41.5"; do
//     echo "$pt" | gdaltransform -s_srs "+proj=longlat +datum=WGS84 +no_defs" -t_srs EPSG:5070
//   done
// then take min/max and pad ±5000.
const CO_UT_BBOX_ALBERS_PADDED = [
  "-1505716.59", "1503859.65",
  "-450447.90", "2185612.70",
];

interface LoaderResult {
  id: string;
  table: string;
  rowsBefore: number;
  rowsAfter: number;
  invalidGeomFixed: number;
  durationMs: number;
}

// ---------------------------------------------------------------------------
// DATABASE_URL → libpq conn string + PGPASSWORD env var
// ---------------------------------------------------------------------------
function libpqEscape(v: string): string {
  return `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

interface PgConn {
  connStr: string;
  password: string;
}

function buildPgConn(url: string): PgConn {
  const u = new URL(url);
  const host = u.hostname;
  const port = u.port || "5432";
  const user = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  const dbname = u.pathname.replace(/^\//, "") || "postgres";
  const sslmode = new URLSearchParams(u.search).get("sslmode") ?? "require";
  // Password is passed via PGPASSWORD env var, not in argv (visible in
  // process listings on Windows). All other fields go in the conn string.
  const connStr =
    `PG:host=${libpqEscape(host)} ` +
    `port=${libpqEscape(port)} ` +
    `dbname=${libpqEscape(dbname)} ` +
    `user=${libpqEscape(user)} ` +
    `sslmode=${libpqEscape(sslmode)}`;
  return { connStr, password };
}

// ---------------------------------------------------------------------------
// CLI flag parsing
// ---------------------------------------------------------------------------
function parseOnlyFlag(): Set<string> | null {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--only=")) {
      let v = a.slice("--only=".length);
      if (!v && i + 1 < args.length) v = args[i + 1] ?? "";
      if (v) return new Set(v.split(",").map((s) => s.trim()).filter(Boolean));
    }
    if (a === "--only" && i + 1 < args.length) {
      return new Set(args[i + 1].split(",").map((s) => s.trim()).filter(Boolean));
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// postgres-js options for the ETL session.
//
//   1. `connection.options: "-c statement_timeout=0"` — passed as a libpq
//      startup option, so every connection postgres-js opens starts with
//      statement_timeout disabled. Required because GIST index builds,
//      ST_MakeValid sweeps, and ANALYZE on PAD-US-sized tables routinely
//      exceed Supabase's 2-min direct-connection default.
//   2. `idle_timeout: 5` — close the postgres-js socket after 5 s idle, a
//      defensive setting that mostly mattered when the session spanned
//      ogr2ogr (it doesn't anymore — see withSql below).
//
// Application code (DATABASE_URL pooler) uses neither setting; these only
// affect ETL scripts on DATABASE_URL_DIRECT.
// ---------------------------------------------------------------------------
const PG_OPTS: postgres.Options<Record<string, postgres.PostgresType>> = {
  prepare: false,
  max: 1,
  idle_timeout: 5,
  onnotice: () => {},
  connection: { options: "-c statement_timeout=0" },
};

/**
 * Run `fn` with a fresh, short-lived postgres-js client. The client is
 * always closed before returning, even on error.
 *
 * We deliberately do NOT hold a postgres-js connection across ogr2ogr's
 * subprocess: a multi-minute idle socket gets reset by an intermediary in
 * front of Supabase, and the next query throws ECONNRESET regardless of
 * idle_timeout / TCP keepalive / SET statement_timeout=0. Opening one
 * short-lived client per phase makes each phase's connection too young to
 * be reset.
 */
async function withSql<T>(
  databaseUrl: string,
  fn: (sql: postgres.Sql) => Promise<T>,
): Promise<T> {
  const sql = postgres(databaseUrl, PG_OPTS);
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

// ---------------------------------------------------------------------------
// SQL helpers — `sql(name)` injects an identifier (safe vs. SQL injection).
// ---------------------------------------------------------------------------
async function rowCount(sql: postgres.Sql, table: string): Promise<number> {
  const r = await sql<{ n: string }[]>`SELECT COUNT(*)::bigint AS n FROM ${sql(table)}`;
  return Number(r[0].n);
}

async function truncate(sql: postgres.Sql, table: string): Promise<void> {
  await sql`TRUNCATE TABLE ${sql(table)} RESTART IDENTITY`;
}

async function fixInvalidGeoms(sql: postgres.Sql, table: string): Promise<number> {
  // Two stacked PostGIS issues require this shape:
  //
  // 1) ST_MakeValid can return GeometryCollection on mixed-dimensional
  //    repair output; the strict geometry(MultiPolygon, 4326) column
  //    rejects via typmod (gserialized_typmod.c:175 — code 22023).
  //    ST_CollectionExtract(geom, 3) keeps only polygons; ST_Multi wraps
  //    to MultiPolygon. Standard PostGIS idiom.
  //
  // 2) A single UPDATE running ST_MakeValid over many rows — or over
  //    even one pathological row — trips an unseen Supabase per-statement
  //    resource limit on direct connections. The backend is killed and
  //    the client sees `read ECONNRESET` mid-execution. We batch in
  //    chunks of 10 AND filter out the largest geometries: PAD-US has
  //    rows like id=371 with 676k vertices that exceed the budget even
  //    in a batch of 1. ST_NPoints < 50000 keeps the working set
  //    comfortably under the threshold (empirically verified: 11 rows
  //    are skipped on PAD-US after the CO+UT bbox filter, 249 process
  //    cleanly in ~25 iterations).
  //
  // Surviving invalid geometries are left in the table. Modern PostGIS
  // ST_Intersects / ST_DWithin / GIST indexing tolerate invalid input
  // for most query patterns; downstream verify can flag the skips.
  const SKIP_THRESHOLD = 50000;
  const BATCH = 10;

  const skippedRows = await sql<{ skipped: number }[]>`
    SELECT COUNT(*)::int AS skipped FROM ${sql(table)}
     WHERE NOT ST_IsValid(geom) AND ST_NPoints(geom) >= ${SKIP_THRESHOLD}
  `;
  const skipped = skippedRows[0].skipped;
  if (skipped > 0) {
    console.warn(
      `  fixInvalidGeoms(${table}): skipping ${skipped} rows with >= ${SKIP_THRESHOLD} ST_NPoints — left invalid`,
    );
  }

  let total = 0;
  while (true) {
    const r = await sql`
      UPDATE ${sql(table)}
         SET geom = ST_Multi(ST_CollectionExtract(ST_MakeValid(geom), 3))
       WHERE id IN (
         SELECT id FROM ${sql(table)}
          WHERE NOT ST_IsValid(geom) AND ST_NPoints(geom) < ${SKIP_THRESHOLD}
          LIMIT ${BATCH}
       )
    `;
    if (r.count === 0) break;
    total += r.count;
  }
  return total;
}

async function analyzeTable(sql: postgres.Sql, table: string): Promise<void> {
  await sql`ANALYZE ${sql(table)}`;
}

async function dropGeomIndex(sql: postgres.Sql, indexName: string): Promise<void> {
  await sql`DROP INDEX IF EXISTS ${sql(indexName)}`;
}

async function recreateGeomIndex(
  sql: postgres.Sql,
  indexName: string,
  table: string,
): Promise<void> {
  await sql`CREATE INDEX IF NOT EXISTS ${sql(indexName)} ON ${sql(table)} USING GIST (geom)`;
}

// ---------------------------------------------------------------------------
// Standard ogr2ogr arg builder.
// COPY mode: PG_USE_COPY=YES + PG_USE_BASE64=YES turns ogr2ogr's PG driver
// into a COPY-based bulk writer (orders of magnitude faster than INSERT).
// -gt 65536 commits every 65k features so a single network blip doesn't
// roll back the whole load.
// SPATIAL_INDEX=NONE / PRECISION=NO are layer-creation options that are
// formally ignored on -append, but harmless to set; we still drop+recreate
// the GIST index manually around each load for the real speedup.
// ---------------------------------------------------------------------------
function commonOgrArgs(targetTable: string, geomNlt: "PROMOTE_TO_MULTI" | "MULTILINESTRING" | "MULTIPOLYGON"): string[] {
  return [
    "-f", "PostgreSQL",
    "-t_srs", "EPSG:4326",
    "-nln", targetTable,
    // -nlt PROMOTE_TO_MULTI: single Polygon → MultiPolygon
    // -nlt CONVERT_TO_LINEAR: tessellates curve geometries
    // (CurvePolygon, MultiSurface, etc.) into linear
    // approximations at the OGR translation layer. Required for
    // PAD-US's File Geodatabase, which stores some polygons with
    // circular arcs that the OpenFileGDB driver does not flatten
    // via read-time config.
    "-nlt", geomNlt,
    "-nlt", "CONVERT_TO_LINEAR",
    "-lco", "GEOMETRY_NAME=geom",
    "-lco", "FID=id",
    "-lco", "SPATIAL_INDEX=NONE",
    "-lco", "PRECISION=NO",
    "-append",
    "-progress",
    // Note: -gt is mutually exclusive with -skipfailures in ogr2ogr 3.x
    // (Usage: "[-skipfailures]|[-gt <n>|unlimited]"). The user's COPY-mode
    // spec includes -gt 65536 for transaction batching, so we drop
    // -skipfailures. Per-feature transient errors will fail the whole load
    // (which is what we want — silent partial loads are worse).
    "-gt", "65536",
    // Note: -makevalid was tried earlier when we had -clipdst, but it
    // converts some PAD-US MultiPolygons to MultiSurface, which doesn't
    // fit a strict-typed geom column (MultiPolygon, 4326). Without
    // -clipdst we don't need pre-clean; the post-load
    // `UPDATE ... SET geom = ST_MakeValid(geom)` on the destination side
    // handles any residual invalidity safely (PostGIS enforces the column
    // type and returns MultiPolygon).
    "--config", "OGR_TRUNCATE", "NO",
    "--config", "PG_USE_COPY", "YES",
    "--config", "PG_USE_BASE64", "YES",
  ];
}

// Per-loader index name → table name. Migrations 0003/0006 created these
// indexes; we drop them before COPY and recreate after.
const GEOM_INDEX: Record<string, { index: string; table: string }> = {
  padus:                     { index: "padus_geom_gix", table: "padus" },
  surface_management_agency: { index: "surface_management_agency_geom_gix", table: "surface_management_agency" },
  usfs_road_mvum:            { index: "usfs_road_mvum_geom_gix", table: "usfs_road_mvum" },
  usfs_trail_mvum:           { index: "usfs_trail_mvum_geom_gix", table: "usfs_trail_mvum" },
  usfs_wilderness:           { index: "usfs_wilderness_geom_gix", table: "usfs_wilderness" },
  tribal_lar:                { index: "tribal_lar_geom_gix", table: "tribal_lar" },
};

// ---------------------------------------------------------------------------
// Loader: PAD-US (clip to CO+UT, project columns we keep)
// ---------------------------------------------------------------------------
async function loadPadus(pg: PgConn, databaseUrl: string, signal?: AbortSignal): Promise<LoaderResult> {
  const t0 = Date.now();
  const table = "padus";
  const idx = GEOM_INDEX[table];

  const rowsBefore = await withSql(databaseUrl, async (sql) => {
    const n = await rowCount(sql, table);
    if (idx) await dropGeomIndex(sql, idx.index);
    await truncate(sql, table);
    return n;
  });

  const sourceSql =
    `SELECT Mang_Name AS mang_name, Mang_Type AS mang_type, ` +
    `Unit_Nm AS unit_nm, GAP_Sts AS gap_sts, IUCN_Cat AS iucn_cat, ` +
    `Des_Tp AS des_tp, State_Nm AS state_nm ` +
    `FROM ${PADUS_LAYER}`;

  // Operation order in ogr2ogr: -sql → -spat (source SRS, Albers metres) →
  // -t_srs (reproject to WGS84). No -clipdst because GEOS topology
  // exceptions on pathological PAD-US polygons (vertex self-touches,
  // slivers) crash ogr2ogr's clip step on this dataset, and -makevalid
  // can't pre-clean what the clip operation introduces. Whole polygons
  // that intersect the padded Albers bbox land in the table; some extend
  // up to ~50km into neighboring states. This is semantically equivalent
  // for our jurisdiction queries (ST_Intersects with route geometry only
  // fires inside CO+UT).
  const args = [
    ...commonOgrArgs(table, "PROMOTE_TO_MULTI"),
    "-spat", ...CO_UT_BBOX_ALBERS_PADDED,
    "-sql", sourceSql,
    pg.connStr,
    PADUS_GDB,
  ];
  await runOgr2Ogr(args, {
    stream: true,
    env: { PGPASSWORD: pg.password },
    redact: [pg.password],
    signal,
  });

  return await withSql(databaseUrl, async (sql) => {
    const fixed = await fixInvalidGeoms(sql, table);
    if (idx) await recreateGeomIndex(sql, idx.index, idx.table);
    await analyzeTable(sql, table);
    const rowsAfter = await rowCount(sql, table);
    return {
      id: "padus",
      table,
      rowsBefore,
      rowsAfter,
      invalidGeomFixed: fixed,
      durationMs: Date.now() - t0,
    };
  });
}

// ---------------------------------------------------------------------------
// Loader: surface_management_agency (derived from PAD-US, managed lands only)
// ---------------------------------------------------------------------------
async function loadSurfaceManagementAgency(
  pg: PgConn,
  databaseUrl: string,
  signal?: AbortSignal,
): Promise<LoaderResult> {
  const t0 = Date.now();
  const table = "surface_management_agency";
  const idx = GEOM_INDEX[table];

  const rowsBefore = await withSql(databaseUrl, async (sql) => {
    const n = await rowCount(sql, table);
    if (idx) await dropGeomIndex(sql, idx.index);
    await truncate(sql, table);
    return n;
  });

  // Mang_Type values in PAD-US 4.0 (verified via ogrinfo):
  //   FED, TRIB, STAT, JNT, NGO, LOC, TERR, DIST, PVT, UNK
  // Keep "managed public" categories: FED, STAT, LOC, TRIB, JNT.
  const sourceSql =
    `SELECT Mang_Name AS mang_name, Mang_Type AS mang_type, ` +
    `Own_Name AS own_name, Own_Type AS own_type, ` +
    `Loc_Nm AS loc_nm, Unit_Nm AS unit_nm, ` +
    `GAP_Sts AS gap_sts, IUCN_Cat AS iucn_cat, ` +
    `Des_Tp AS des_tp, State_Nm AS state_nm ` +
    `FROM ${PADUS_LAYER} ` +
    `WHERE Mang_Type IN ('FED','STAT','LOC','TRIB','JNT')`;

  // See loadPadus() comment for why Albers-projected -spat alone (no -clipdst).
  const args = [
    ...commonOgrArgs(table, "PROMOTE_TO_MULTI"),
    "-spat", ...CO_UT_BBOX_ALBERS_PADDED,
    "-sql", sourceSql,
    pg.connStr,
    PADUS_GDB,
  ];
  await runOgr2Ogr(args, {
    stream: true,
    env: { PGPASSWORD: pg.password },
    redact: [pg.password],
    signal,
  });

  return await withSql(databaseUrl, async (sql) => {
    const fixed = await fixInvalidGeoms(sql, table);
    if (idx) await recreateGeomIndex(sql, idx.index, idx.table);
    await analyzeTable(sql, table);
    const rowsAfter = await rowCount(sql, table);
    return {
      id: "surface_management_agency",
      table,
      rowsBefore,
      rowsAfter,
      invalidGeomFixed: fixed,
      durationMs: Date.now() - t0,
    };
  });
}

// ---------------------------------------------------------------------------
// Loader: USFS Roads (already CO+UT bbox-filtered at download time)
// ---------------------------------------------------------------------------
async function loadUsfsRoads(pg: PgConn, databaseUrl: string, signal?: AbortSignal): Promise<LoaderResult> {
  const t0 = Date.now();
  const table = "usfs_road_mvum";
  const idx = GEOM_INDEX[table];
  const src = path.join(RAW_DIR, "usfs/road_core/usfs_roads_co_ut.geojson");
  const layer = "usfs_roads_co_ut";

  const rowsBefore = await withSql(databaseUrl, async (sql) => {
    const n = await rowCount(sql, table);
    if (idx) await dropGeomIndex(sql, idx.index);
    await truncate(sql, table);
    return n;
  });

  // EDW_RoadBasic has no forest_name/district_name/seasonal/vehicle_class
  // fields. Map what we have; leave the rest NULL (the schema columns from
  // migration 0003 were aspirational based on EDW_RoadCore_01 which is gone).
  const sourceSql =
    `SELECT id AS route_id, name AS route_name, ` +
    `admin_org AS forest_name, oper_maint_level AS vehicle_class, ` +
    `symbol_name ` +
    `FROM ${layer}`;

  const args = [
    ...commonOgrArgs(table, "PROMOTE_TO_MULTI"),
    "-sql", sourceSql,
    pg.connStr,
    src,
  ];
  await runOgr2Ogr(args, {
    stream: true,
    env: { PGPASSWORD: pg.password },
    redact: [pg.password],
    signal,
  });

  return await withSql(databaseUrl, async (sql) => {
    const fixed = await fixInvalidGeoms(sql, table);
    if (idx) await recreateGeomIndex(sql, idx.index, idx.table);
    await analyzeTable(sql, table);
    const rowsAfter = await rowCount(sql, table);
    return {
      id: "usfs_roads",
      table,
      rowsBefore,
      rowsAfter,
      invalidGeomFixed: fixed,
      durationMs: Date.now() - t0,
    };
  });
}

// ---------------------------------------------------------------------------
// Loader: USFS Trails
// ---------------------------------------------------------------------------
async function loadUsfsTrails(pg: PgConn, databaseUrl: string, signal?: AbortSignal): Promise<LoaderResult> {
  const t0 = Date.now();
  const table = "usfs_trail_mvum";
  const idx = GEOM_INDEX[table];
  const src = path.join(RAW_DIR, "usfs/trail_mvum/usfs_trails_co_ut.geojson");
  const layer = "usfs_trails_co_ut";

  const rowsBefore = await withSql(databaseUrl, async (sql) => {
    const n = await rowCount(sql, table);
    if (idx) await dropGeomIndex(sql, idx.index);
    await truncate(sql, table);
    return n;
  });

  // EDW_TrailNFSPublish has 105 fields, most are use-flags. Keep the
  // identity columns and trail_class; vehicle_class/seasonal don't exist
  // as such (would need to derive from the per-mode allowed_*_use fields).
  const sourceSql =
    `SELECT trail_no, trail_name, trail_class, ` +
    `admin_org AS forest_name ` +
    `FROM ${layer}`;

  const args = [
    ...commonOgrArgs(table, "PROMOTE_TO_MULTI"),
    "-sql", sourceSql,
    pg.connStr,
    src,
  ];
  await runOgr2Ogr(args, {
    stream: true,
    env: { PGPASSWORD: pg.password },
    redact: [pg.password],
    signal,
  });

  return await withSql(databaseUrl, async (sql) => {
    const fixed = await fixInvalidGeoms(sql, table);
    if (idx) await recreateGeomIndex(sql, idx.index, idx.table);
    await analyzeTable(sql, table);
    const rowsAfter = await rowCount(sql, table);
    return {
      id: "usfs_trails",
      table,
      rowsBefore,
      rowsAfter,
      invalidGeomFixed: fixed,
      durationMs: Date.now() - t0,
    };
  });
}

// ---------------------------------------------------------------------------
// Loader: USFS Wilderness (national → clip to CO+UT)
// ---------------------------------------------------------------------------
async function loadUsfsWilderness(
  pg: PgConn,
  databaseUrl: string,
  signal?: AbortSignal,
): Promise<LoaderResult> {
  const t0 = Date.now();
  const table = "usfs_wilderness";
  const idx = GEOM_INDEX[table];
  const src = path.join(
    RAW_DIR,
    "usfs/wilderness/S_USA.Wilderness/S_USA.Wilderness.shp",
  );
  const layer = "S_USA.Wilderness"; // shapefile basename

  const rowsBefore = await withSql(databaseUrl, async (sql) => {
    const n = await rowCount(sql, table);
    if (idx) await dropGeomIndex(sql, idx.index);
    await truncate(sql, table);
    return n;
  });

  // S_USA.Wilderness fields: WILDERNESS, WILDERNE_1, AREAID, BOUNDARYST,
  // GIS_ACRES, WID. No state or designation_year. We map the wilderness
  // name; state will come from spatial join later if needed.
  const sourceSql =
    `SELECT WILDERNESS AS wilderness_name FROM "${layer}"`;

  const args = [
    ...commonOgrArgs(table, "PROMOTE_TO_MULTI"),
    "-clipsrc", ...CO_UT_BBOX,
    "-sql", sourceSql,
    pg.connStr,
    src,
  ];
  await runOgr2Ogr(args, {
    stream: true,
    env: { PGPASSWORD: pg.password },
    redact: [pg.password],
    signal,
  });

  return await withSql(databaseUrl, async (sql) => {
    const fixed = await fixInvalidGeoms(sql, table);
    if (idx) await recreateGeomIndex(sql, idx.index, idx.table);
    await analyzeTable(sql, table);
    const rowsAfter = await rowCount(sql, table);
    return {
      id: "usfs_wilderness",
      table,
      rowsBefore,
      rowsAfter,
      invalidGeomFixed: fixed,
      durationMs: Date.now() - t0,
    };
  });
}

// ---------------------------------------------------------------------------
// Loader: BIA Tribal LAR (national, NO clipping — see sources.ts notes)
// ---------------------------------------------------------------------------
async function loadTribalLar(pg: PgConn, databaseUrl: string, signal?: AbortSignal): Promise<LoaderResult> {
  const t0 = Date.now();
  const table = "tribal_lar";
  const idx = GEOM_INDEX[table];
  const src = path.join(RAW_DIR, "bia/bia_aian_lar_national.geojson");
  const layer = "bia_aian_lar_national";

  const rowsBefore = await withSql(databaseUrl, async (sql) => {
    const n = await rowCount(sql, table);
    if (idx) await dropGeomIndex(sql, idx.index);
    await truncate(sql, table);
    return n;
  });

  // BIA AIAN LAR actual fields (verified via ogrinfo):
  //   OBJECTID, LARID, LARNAME, CLASSIFICATION, GISACRES, REGION, GlobalID
  // Our schema columns are tribe_name, lar_name, state. There is no
  // direct 'state' field — REGION is a BIA admin region (e.g. "Western"),
  // not a US state — so leave state NULL. tribe_name uses LARNAME (the
  // tribe-specific land area name like "Navajo Nation Reservation");
  // lar_name uses CLASSIFICATION (the LAR type like "Reservation").
  const sourceSql =
    `SELECT LARNAME AS tribe_name, ` +
    `CLASSIFICATION AS lar_name ` +
    `FROM ${layer}`;

  const args = [
    ...commonOgrArgs(table, "PROMOTE_TO_MULTI"),
    "-sql", sourceSql,
    pg.connStr,
    src,
  ];
  try {
    await runOgr2Ogr(args, {
      stream: true,
      env: { PGPASSWORD: pg.password },
      redact: [pg.password],
      signal,
    });
  } catch (e) {
    // If we were aborted, don't retry — propagate.
    if (signal?.aborted) throw e;
    // Fallback: load without column mapping. Schema columns we don't fill
    // remain NULL; geom is what matters for tribal lockout detection.
    process.stderr.write(
      `  [warn] mapped load failed (${e instanceof Error ? e.message : e}); retrying without -sql column mapping\n`,
    );
    const fallback = [
      ...commonOgrArgs(table, "PROMOTE_TO_MULTI"),
      pg.connStr,
      src,
    ];
    await runOgr2Ogr(fallback, {
      stream: true,
      env: { PGPASSWORD: pg.password },
      redact: [pg.password],
      signal,
    });
  }

  return await withSql(databaseUrl, async (sql) => {
    const fixed = await fixInvalidGeoms(sql, table);
    if (idx) await recreateGeomIndex(sql, idx.index, idx.table);
    await analyzeTable(sql, table);
    const rowsAfter = await rowCount(sql, table);
    return {
      id: "tribal_lar",
      table,
      rowsBefore,
      rowsAfter,
      invalidGeomFixed: fixed,
      durationMs: Date.now() - t0,
    };
  });
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------
const LOADERS: Array<{
  id: string;
  fn: (pg: PgConn, databaseUrl: string, signal?: AbortSignal) => Promise<LoaderResult>;
}> = [
  { id: "padus", fn: loadPadus },
  { id: "surface_management_agency", fn: loadSurfaceManagementAgency },
  { id: "usfs_roads", fn: loadUsfsRoads },
  { id: "usfs_trails", fn: loadUsfsTrails },
  { id: "usfs_wilderness", fn: loadUsfsWilderness },
  { id: "tribal_lar", fn: loadTribalLar },
];

/** Per-loader stall timeout. If any single loader exceeds this, abort the
 *  entire load and surface the offending source. */
const LOADER_TIMEOUT_MS = 15 * 60 * 1000;

async function main(): Promise<void> {
  // DIAGNOSTIC instrumentation — log-only, no swallowing.
  process.on("unhandledRejection", (err: unknown) => {
    console.error("[UNHANDLED_REJECTION]", err);
    if (err instanceof Error && err.stack) console.error(err.stack);
  });
  process.on("uncaughtException", (err: unknown) => {
    console.error("[UNCAUGHT_EXCEPTION]", err);
    if (err instanceof Error && err.stack) console.error(err.stack);
  });

  // Direct URL only — pooler is too slow for COPY-based loads (proven
  // empirically: 16 min on a single PAD-US load before hitting the org
  // pool's max client conns). The pooler stays for application code.
  const databaseUrl = process.env.DATABASE_URL_DIRECT;
  if (!databaseUrl) {
    console.error(
      "DATABASE_URL_DIRECT is not set. Add it to .env.local (port 5432, " +
        "host db.<project>.supabase.co, user 'postgres'). Bulk COPY won't " +
        "succeed via the pooler at port 6543.",
    );
    process.exit(1);
  }
  const onlyIds = parseOnlyFlag();
  if (onlyIds) {
    // Hard-fail on unknown ids — silent-skip caused a regression run to
    // miss two loaders by typing table names instead of loader ids.
    const knownIds = new Set(LOADERS.map((l) => l.id).concat(["poi_library"]));
    const unknown = [...onlyIds].filter((id) => !knownIds.has(id));
    if (unknown.length > 0) {
      console.error(
        `[ERROR] Unknown --only id(s): ${unknown.join(", ")}. ` +
        `Valid ids: ${[...knownIds].join(", ")}.`,
      );
      process.exit(1);
    }
  }
  const targets = onlyIds ? LOADERS.filter((l) => onlyIds.has(l.id)) : LOADERS;
  if (onlyIds && targets.length === 0) {
    console.error(
      `--only matched no loader. Known: ${LOADERS.map((l) => l.id).join(", ")}`,
    );
    process.exit(1);
  }

  console.log(
    onlyIds
      ? `Step 5b load (--only=${[...onlyIds].join(",")})`
      : "Step 5b load: all sources",
  );

  const pg = buildPgConn(databaseUrl);

  const results: LoaderResult[] = [];
  for (const t of targets) {
    console.log(`\n=== ${t.id} ===`);
    const abort = new AbortController();
    const timer = setTimeout(() => {
      console.error(
        `  [TIMEOUT] ${t.id} exceeded ${LOADER_TIMEOUT_MS / 60000} min — aborting`,
      );
      abort.abort();
    }, LOADER_TIMEOUT_MS);
    timer.unref();
    try {
      const r = await t.fn(pg, databaseUrl, abort.signal);
      clearTimeout(timer);
      results.push(r);
      console.log(
        `  ${r.table}: ${r.rowsBefore} → ${r.rowsAfter} rows  ` +
        `(invalid geoms fixed: ${r.invalidGeomFixed}, ` +
        `${(r.durationMs / 1000).toFixed(1)}s)`,
      );
    } catch (e) {
      clearTimeout(timer);
      if (abort.signal.aborted) {
        throw new Error(
          `Per-loader 15-min timeout exceeded on '${t.id}'. Aborting entire load.`,
        );
      }
      throw e;
    }
  }

  // Seed POI library at the end (only when running the full set, or when
  // --only includes "poi_library" explicitly). POI seed has no subprocess
  // in front of it, so a single short-lived postgres-js client is fine.
  const seedPoi = !onlyIds || onlyIds.has("poi_library");
  if (seedPoi) {
    console.log(`\n=== poi_library (seed) ===`);
    const { before, after, stats } = await withSql(databaseUrl, async (sql) => {
      const before = await rowCount(sql, "poi_library");
      const stats = await seedPoiLibrary(sql);
      const after = await rowCount(sql, "poi_library");
      return { before, after, stats };
    });
    console.log(
      `  poi_library: ${before} → ${after} rows  ` +
      `(inserted: ${stats.inserted}, updated: ${stats.updated})`,
    );
    results.push({
      id: "poi_library",
      table: "poi_library",
      rowsBefore: before,
      rowsAfter: after,
      invalidGeomFixed: 0,
      durationMs: 0,
    });
  }

  console.log("\n=== Final summary ===");
  console.log("table".padEnd(28) + "rows".padEnd(10) + "invalid-fixed".padEnd(15) + "time");
  console.log("-".repeat(70));
  for (const r of results) {
    console.log(
      r.table.padEnd(28) +
        String(r.rowsAfter).padEnd(10) +
        String(r.invalidGeomFixed).padEnd(15) +
        (r.durationMs > 0 ? `${(r.durationMs / 1000).toFixed(1)}s` : ""),
    );
  }
}

if (!process.env.VITEST) {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("FAILED:", msg);
    process.exit(1);
  });
}
