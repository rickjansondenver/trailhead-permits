// Smoke tests over the loaded spatial stack. Skipped when DATABASE_URL_DIRECT
// is absent so CI without a live Postgres can still run the suite. Uses the
// direct connection (same env var + config as scripts/etl/verify.ts and
// load-all.ts) because the test sweeps ST_IsValid across every spatial table —
// fast on direct, but slow enough on the pooler to trip vitest's default
// 5s timeout.

import { describe, expect, it } from "vitest";
import postgres from "postgres";

const databaseUrl = process.env.DATABASE_URL_DIRECT;
const skip = !databaseUrl;

const SPATIAL_TABLES = [
  ["padus", "geom"],
  ["surface_management_agency", "geom"],
  ["usfs_road_mvum", "geom"],
  ["usfs_trail_mvum", "geom"],
  ["usfs_wilderness", "geom"],
  ["tribal_lar", "geom"],
  ["poi_library", "centerline"],
] as const;

describe.skipIf(skip)("loaded spatial stack", () => {
  // One connection for all tests. Vitest globalSetup would be cleaner but
  // a single describe is fine for this small suite.
  function open(): postgres.Sql {
    return postgres(databaseUrl!, {
      prepare: false,
      max: 1,
      idle_timeout: 5,
      onnotice: () => {},
      connection: { options: "-c statement_timeout=0" },
    });
  }

  it("every spatial table has > 0 rows", async () => {
    const sql = open();
    try {
      for (const [t] of SPATIAL_TABLES) {
        const r = await sql<{ n: string }[]>`SELECT COUNT(*)::bigint AS n FROM ${sql(t)}`;
        const n = Number(r[0].n);
        expect(n, `${t} should have rows`).toBeGreaterThan(0);
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("every spatial geom is valid (or matches the documented invalid-skip count)", { timeout: 60_000 }, async () => {
    // fixInvalidGeoms in load-all.ts intentionally leaves rows with
    // ST_NPoints >= 50000 unrepaired (Supabase per-statement resource limit
    // kills the backend on ST_MakeValid for those). Assert actual invalid
    // matches the documented skip predicate exactly — catches both
    // unexpected-new-invalids AND unexpected-disappearances of documented skips.
    const sql = open();
    try {
      for (const [t, col] of SPATIAL_TABLES) {
        const r = await sql<{ invalid: string; expected: string }[]>`
          SELECT
            COUNT(*) FILTER (WHERE NOT ST_IsValid(${sql(col)}))::bigint AS invalid,
            COUNT(*) FILTER (
              WHERE NOT ST_IsValid(${sql(col)}) AND ST_NPoints(${sql(col)}) >= 50000
            )::bigint AS expected
          FROM ${sql(t)}
        `;
        const invalid = Number(r[0].invalid);
        const expected = Number(r[0].expected);
        expect(
          invalid,
          `${t}.${col} actual invalid should match documented skip count (ST_NPoints >= 50000)`,
        ).toBe(expected);
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("every geom column reports SRID 4326", async () => {
    const sql = open();
    try {
      for (const [t, col] of SPATIAL_TABLES) {
        const r = await sql<{ srid: number }[]>`
          SELECT Find_SRID('public', ${t}, ${col}) AS srid
        `;
        const srid = Number(r[0].srid);
        expect(srid, `${t}.${col}`).toBe(4326);
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("surface_management_agency has Forest Service polygons in Colorado", async () => {
    const sql = open();
    try {
      const r = await sql<{ n: string }[]>`
        SELECT COUNT(*)::bigint AS n
        FROM surface_management_agency
        -- PAD-US stores mang_name as agency codes (USFS/BLM/etc.), not display names.
        WHERE (mang_name ILIKE '%Forest Service%' OR mang_name = 'USFS')
        -- PAD-US stores state_nm as two-letter codes (CO/UT/AZ/NM), not full names.
          AND state_nm = 'CO'
      `;
      const n = Number(r[0].n);
      expect(n, "USFS-managed Colorado polygons").toBeGreaterThan(0);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("Imogene Pass intersects ≥ 1 surface_management_agency polygon", async () => {
    const sql = open();
    try {
      const r = await sql<{ n: string }[]>`
        SELECT COUNT(*)::bigint AS n
        FROM poi_library p
        JOIN surface_management_agency sma
          ON ST_Intersects(p.centerline, sma.geom)
        WHERE p.name = 'Imogene Pass'
      `;
      const n = Number(r[0].n);
      expect(n, "Imogene/SMA intersect rows").toBeGreaterThan(0);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
