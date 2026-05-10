import { describe, it, expect, afterAll } from "vitest";
import { sql } from "./sql";

const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)("direct postgres client", () => {
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("runs SELECT 1 AS ok", async () => {
    const rows = await sql<Array<{ ok: number }>>`SELECT 1 AS ok`;
    expect(rows[0]?.ok).toBe(1);
  });
});
