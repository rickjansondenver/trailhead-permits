import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { runMigrations } from "./migrate";

const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)("migration runner", () => {
  let sql: postgres.Sql;
  let tmpDir: string;
  let migTable: string;
  let testTableA: string;

  beforeAll(() => {
    sql = postgres(process.env.DATABASE_URL!, {
      prepare: false,
      max: 1,
      idle_timeout: 5,
      onnotice: () => {},
    });
    const suffix = randomBytes(4).toString("hex");
    migTable = `_test_mig_${suffix}`;
    testTableA = `_test_a_${suffix}`;
    tmpDir = mkdtempSync(join(tmpdir(), "thp-mig-"));
  });

  afterAll(async () => {
    await sql.unsafe(`DROP TABLE IF EXISTS ${testTableA}`).catch(() => {});
    await sql.unsafe(`DROP TABLE IF EXISTS ${migTable}`).catch(() => {});
    await sql.end({ timeout: 5 });
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("applies a brand-new migration", async () => {
    writeFileSync(
      join(tmpDir, "0001_init.sql"),
      `CREATE TABLE ${testTableA} (id int);`,
    );
    const r = await runMigrations({ sql, dir: tmpDir, table: migTable });
    expect(r.applied).toEqual(["0001_init.sql"]);

    const rows = (await sql.unsafe(
      `SELECT count(*)::int AS n FROM ${testTableA}`,
    )) as Array<{ n: number }>;
    expect(rows[0].n).toBe(0);
  });

  it("skips an already-applied migration on re-run", async () => {
    const r = await runMigrations({ sql, dir: tmpDir, table: migTable });
    expect(r.applied).toEqual([]);
    expect(r.alreadyApplied).toEqual(["0001_init.sql"]);
  });

  it("errors loudly on checksum drift of an applied file", async () => {
    // Same filename, different content -> drift.
    writeFileSync(
      join(tmpDir, "0001_init.sql"),
      `CREATE TABLE ${testTableA} (id int, label text);`,
    );
    await expect(
      runMigrations({ sql, dir: tmpDir, table: migTable }),
    ).rejects.toThrow(/drift/i);
  });
});
