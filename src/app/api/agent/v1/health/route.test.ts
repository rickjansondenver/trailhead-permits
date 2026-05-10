import { describe, it, expect } from "vitest";
import { GET } from "./route";

describe("GET /api/agent/v1/health", () => {
  it("returns ok with version and ISO timestamp", async () => {
    const res = await GET();
    expect(res.status).toBe(200);

    const body = (await res.json()) as { ok: boolean; version: string; timestamp: string };
    expect(body.ok).toBe(true);
    expect(body.version).toBe("0.1.0");
    expect(typeof body.timestamp).toBe("string");
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
  });
});
