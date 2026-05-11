// Standalone reproducer / investigation script for the spatial loader.
// Used to isolate the ST_MakeValid + Supabase backend-kill bug that
// produced spurious read ECONNRESET errors during the PAD-US load —
// see fixInvalidGeoms in load-all.ts for the documented fix.
//
// Pattern: postgres-js connection → ogr2ogr subprocess → postgres-js
// connection. Useful for any future "is this the loader's fault or
// ogr2ogr's or Supabase's?" diagnostic. Restore prior trySecond*
// variants from git history when re-using.

import postgres from "postgres";
import { spawn } from "node:child_process";

const databaseUrl = process.env.DATABASE_URL_DIRECT;
if (!databaseUrl) throw new Error("DATABASE_URL_DIRECT required");

const PG_OPTS = {
  prepare: false,
  max: 1,
  idle_timeout: 5,
  onnotice: () => {},
  connection: { options: "-c statement_timeout=0" },
} as const;

process.on("unhandledRejection", (err) => {
  console.error("[UNHANDLED_REJECTION]", err);
});
process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT_EXCEPTION]", err);
});

async function tryConnect(label: string): Promise<void> {
  console.log(`[${label}] postgres() called`);
  const sql = postgres(databaseUrl!, PG_OPTS);
  try {
    console.log(`[${label}] running SELECT 1`);
    const result = await sql`SELECT 1 AS v`;
    console.log(`[${label}] query result:`, result);
  } catch (e) {
    console.error(`[${label}] query failed:`, e);
  } finally {
    console.log(`[${label}] sql.end() starting`);
    try {
      await sql.end({ timeout: 5 });
      console.log(`[${label}] sql.end() resolved`);
    } catch (e) {
      console.error(`[${label}] sql.end() rejected:`, e);
    }
  }
}

// Filtered batched fix: idiom + LIMIT 10 + ST_NPoints < 50000 filter to
// exclude the 11 largest invalid rows that exceed Supabase's per-statement
// budget even at BATCH=1. Surviving invalid rows are left in the table.
async function trySecondFilteredFix(): Promise<void> {
  console.log("[second] postgres() called");
  const sql = postgres(databaseUrl!, PG_OPTS);
  const SKIP_THRESHOLD = 50000;
  const BATCH = 10;
  try {
    const skipped = await sql.unsafe<{ n: string }[]>(
      `SELECT COUNT(*)::bigint AS n FROM padus
          WHERE NOT ST_IsValid(geom) AND ST_NPoints(geom) >= ${SKIP_THRESHOLD}`,
    );
    console.log(`[second] skipping ${skipped[0].n} rows with >= ${SKIP_THRESHOLD} points`);

    const eligible = await sql.unsafe<{ n: string }[]>(
      `SELECT COUNT(*)::bigint AS n FROM padus
          WHERE NOT ST_IsValid(geom) AND ST_NPoints(geom) < ${SKIP_THRESHOLD}`,
    );
    console.log(`[second] eligible for repair: ${eligible[0].n}`);

    let total = 0;
    let iter = 0;
    while (true) {
      iter++;
      const t0 = Date.now();
      const result = await sql.unsafe(
        `UPDATE padus
               SET geom = ST_Multi(ST_CollectionExtract(ST_MakeValid(geom), 3))
             WHERE id IN (
               SELECT id FROM padus
                WHERE NOT ST_IsValid(geom) AND ST_NPoints(geom) < ${SKIP_THRESHOLD}
                LIMIT ${BATCH}
             )`,
      );
      const dt = Date.now() - t0;
      const count = (result as { count?: number }).count ?? (result as unknown[]).length;
      console.log(`[second] iter=${iter} count=${count} elapsed=${dt}ms`);
      if (count === 0) break;
      total += count;
      if (iter > 100) {
        console.error("[second] aborting — exceeded 100 iterations");
        break;
      }
    }
    console.log(`[second] total fixed: ${total}`);
  } catch (e) {
    console.error("[second] failed:", e);
  } finally {
    console.log("[second] sql.end() starting");
    try {
      await sql.end({ timeout: 5 });
      console.log("[second] sql.end() resolved");
    } catch (e) {
      console.error("[second] sql.end() rejected:", e);
    }
  }
}

// Investigation-only: SELECT the geometry-size distribution of invalid rows.
// No UPDATEs. Identifies whether a single row (or small set) is grossly
// larger than the rest — the H2 candidate killer.
async function trySecondInvestigateInvalidGeoms(): Promise<void> {
  console.log("[second] postgres() called");
  const sql = postgres(databaseUrl!, PG_OPTS);
  try {
    console.log("[second] computing size distribution of invalid geoms");
    const stats = await sql.unsafe<Array<{
      total: string; min_pts: number; avg_pts: number; max_pts: number;
      min_parts: number; avg_parts: number; max_parts: number;
    }>>(`
      SELECT
        COUNT(*) AS total,
        MIN(ST_NPoints(geom)) AS min_pts,
        AVG(ST_NPoints(geom))::int AS avg_pts,
        MAX(ST_NPoints(geom)) AS max_pts,
        MIN(ST_NumGeometries(geom)) AS min_parts,
        AVG(ST_NumGeometries(geom))::int AS avg_parts,
        MAX(ST_NumGeometries(geom)) AS max_parts
      FROM padus WHERE NOT ST_IsValid(geom)
    `);
    console.log("[second] stats:", JSON.stringify(stats[0]));

    console.log("[second] top 30 invalid by ST_NPoints");
    const top = await sql.unsafe<Array<{ id: number; npoints: number; nparts: number }>>(`
      SELECT id, ST_NPoints(geom) AS npoints, ST_NumGeometries(geom) AS nparts
      FROM padus WHERE NOT ST_IsValid(geom)
      ORDER BY ST_NPoints(geom) DESC
      LIMIT 30
    `);
    for (const r of top) {
      console.log(`[second]   id=${r.id} npoints=${r.npoints} nparts=${r.nparts}`);
    }

    console.log("[second] approximate row scan order — first 80 invalid by ctid");
    const scan = await sql.unsafe<Array<{ id: number; npoints: number; nparts: number }>>(`
      SELECT id, ST_NPoints(geom) AS npoints, ST_NumGeometries(geom) AS nparts
      FROM padus WHERE NOT ST_IsValid(geom)
      ORDER BY ctid
      LIMIT 80
    `);
    for (const r of scan) {
      console.log(`[second]   ctid_order id=${r.id} npoints=${r.npoints} nparts=${r.nparts}`);
    }
  } catch (e) {
    console.error("[second] failed:", e);
  } finally {
    console.log("[second] sql.end() starting");
    try {
      await sql.end({ timeout: 5 });
      console.log("[second] sql.end() resolved");
    } catch (e) {
      console.error("[second] sql.end() rejected:", e);
    }
  }
}

// Phase 1 replica: byte-identical SQL to what the loader sends in loadPadus's
// phase 1 (SELECT COUNT(*)::bigint, DROP INDEX IF EXISTS padus_geom_gix,
// TRUNCATE TABLE padus RESTART IDENTITY). sql.unsafe used only to avoid
// importing the loader's sql(identifier) helper — the SQL strings themselves
// are exactly what postgres-js sends in the failing loader.
async function tryFirstPhase1(): Promise<void> {
  console.log("[first] postgres() called");
  const sql = postgres(databaseUrl!, PG_OPTS);
  try {
    console.log("[first] SELECT COUNT(*) FROM padus");
    const before = await sql.unsafe<{ n: string }[]>(
      "SELECT COUNT(*)::bigint AS n FROM padus",
    );
    console.log("[first] rowsBefore=" + before[0].n);

    console.log("[first] DROP INDEX IF EXISTS padus_geom_gix");
    await sql.unsafe("DROP INDEX IF EXISTS padus_geom_gix");

    console.log("[first] TRUNCATE TABLE padus RESTART IDENTITY");
    await sql.unsafe("TRUNCATE TABLE padus RESTART IDENTITY");
  } catch (e) {
    console.error("[first] failed:", e);
    throw e;
  } finally {
    console.log("[first] sql.end() starting");
    try {
      await sql.end({ timeout: 5 });
      console.log("[first] sql.end() resolved");
    } catch (e) {
      console.error("[first] sql.end() rejected:", e);
    }
  }
}

function runOgr2Ogr(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    console.log("[ogr2ogr] spawn");
    const child = spawn("ogr2ogr", args, {
      shell: false,
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      console.log(`[ogr2ogr] exited code=${code} signal=${signal}`);
      if (code === 0) resolve();
      else reject(new Error(`ogr2ogr exited ${code} signal=${signal}`));
    });
  });
}

async function main() {
  await tryFirstPhase1();

  console.log("--- ogr2ogr ---");

  // Parse the password out of DATABASE_URL_DIRECT — keep this script self-contained.
  const url = new URL(databaseUrl!);
  const password = decodeURIComponent(url.password);

  // Verbatim argv from data/etl-load-sleep2s.log's "$ ogr2ogr ..." line.
  // -sql clause reconstructed from loadPadus.sourceSql in load-all.ts since the
  // log display truncated it (it's the same string the loader passes).
  const args = [
    "-f", "PostgreSQL",
    "-t_srs", "EPSG:4326",
    "-nln", "padus",
    "-nlt", "PROMOTE_TO_MULTI",
    "-nlt", "CONVERT_TO_LINEAR",
    "-lco", "GEOMETRY_NAME=geom",
    "-lco", "FID=id",
    "-lco", "SPATIAL_INDEX=NONE",
    "-lco", "PRECISION=NO",
    "-append",
    "-progress",
    "-gt", "65536",
    "--config", "OGR_TRUNCATE", "NO",
    "--config", "PG_USE_COPY", "YES",
    "--config", "PG_USE_BASE64", "YES",
    "-spat", "-1505716.59", "1503859.65", "-450447.90", "2185612.70",
    "-sql",
    "SELECT Mang_Name AS mang_name, Mang_Type AS mang_type, " +
      "Unit_Nm AS unit_nm, GAP_Sts AS gap_sts, IUCN_Cat AS iucn_cat, " +
      "Des_Tp AS des_tp, State_Nm AS state_nm " +
      "FROM PADUS4_0Combined_Proclamation_Marine_Fee_Designation_Easement",
    "PG:host='db.qvubmoovsivuenanmqyb.supabase.co' port='5432' " +
      "dbname='postgres' user='postgres' sslmode='require'",
    "data/raw/padus/PADUS4_0Geodatabase/PADUS4_0_Geodatabase.gdb",
  ];

  await runOgr2Ogr(args, { ...process.env, PGPASSWORD: password });

  console.log("--- sleep 2s ---");
  await new Promise((r) => setTimeout(r, 2000));

  await trySecondFilteredFix();
  console.log("done");
}

main().catch((err) => {
  console.error("MAIN_FAILED:", err);
  process.exit(1);
});
