// Tests for POST /api/intersect. The happy-path test hits the real database
// to verify end-to-end behavior against loaded PostGIS data; it skips when
// DATABASE_URL is absent (same pattern as scripts/etl/load-all.test.ts).
// The parser-error tests run unconditionally — they don't touch the DB.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { POST } from "./route";

const fixturePath = join(import.meta.dirname, "__fixtures__", "imogene-pass.gpx");
const imogeneGpx = readFileSync(fixturePath, "utf8");

interface Segment {
  mang_name: string | null;
  unit_nm: string | null;
  overlap_miles: number;
}

const skipDb = !process.env.DATABASE_URL;

describe.skipIf(skipDb)("POST /api/intersect — happy path (Imogene Pass fixture)", () => {
  it("returns three USFS segments matching the verify.ts moment-of-truth", async () => {
    const req = new Request("http://test.local/api/intersect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gpx: imogeneGpx }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    const segments = (await res.json()) as Segment[];
    expect(segments).toHaveLength(3);

    // Same values verify.ts asserts (9.6757 / 7.8550 / 2.0271 to 4 decimals;
    // 9.68 / 7.85 / 2.03 to 2 decimals). Loose tolerance because
    // ST_Length(geography) varies slightly across PostGIS versions/builds —
    // we care that the numbers are recognizably the same, not bit-equal.
    expect(segments[0].overlap_miles).toBeCloseTo(9.6757, 2);
    expect(segments[1].overlap_miles).toBeCloseTo(7.8550, 2);
    expect(segments[2].overlap_miles).toBeCloseTo(2.0271, 2);

    // Agency + unit naming from PAD-US.
    expect(segments[0].mang_name).toBe("USFS");
    expect(segments[1].mang_name).toBe("USFS");
    expect(segments[2].mang_name).toBe("USFS");
    expect(segments[0].unit_nm).toBe("Uncompahgre National Forest");
    expect(segments[1].unit_nm).toBe("Uncompahgre National Forest");
    expect(segments[2].unit_nm).toBe("Whitehouse Mountain Roadless Area");

    // Sort order: overlap_miles DESC.
    for (let i = 1; i < segments.length; i++) {
      expect(segments[i - 1].overlap_miles).toBeGreaterThanOrEqual(
        segments[i].overlap_miles,
      );
    }
  });

  it("accepts multipart/form-data with a gpx file field", async () => {
    const form = new FormData();
    form.set("gpx", new Blob([imogeneGpx], { type: "application/gpx+xml" }), "imogene.gpx");
    const req = new Request("http://test.local/api/intersect", {
      method: "POST",
      body: form,
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    const segments = (await res.json()) as Segment[];
    expect(segments.length).toBeGreaterThanOrEqual(1);
    expect(segments[0].mang_name).toBe("USFS");
  });
});

// Parser-error / request-shape tests — don't touch the database.
describe("POST /api/intersect — bad requests", () => {
  it("returns 400 for empty GPX body", async () => {
    const req = new Request("http://test.local/api/intersect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gpx: "" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/empty/i);
  });

  it("returns 400 for malformed XML", async () => {
    const req = new Request("http://test.local/api/intersect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gpx: "<gpx><trk><trkseg>not closed" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error.toLowerCase()).toContain("gpx");
  });

  it("returns 400 for GPX with no track or route", async () => {
    const noTrack =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">` +
      `<metadata><name>No track here</name></metadata>` +
      `</gpx>`;
    const req = new Request("http://test.local/api/intersect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gpx: noTrack }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/no track|<trk>|<rte>/i);
  });

  it("returns 400 for GPX with a single-point track (no usable LineString)", async () => {
    // togeojson silently drops a <trk> that has only one <trkpt> (it can't
    // form a meaningful line), so the parser returns "no track/route line
    // geometry" rather than "< 2 coords". Either message is acceptable as
    // long as the response is a 400 with a GPX-related explanation.
    const onePoint =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">` +
      `<trk><trkseg><trkpt lat="37.937" lon="-107.812"/></trkseg></trk>` +
      `</gpx>`;
    const req = new Request("http://test.local/api/intersect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gpx: onePoint }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/fewer than 2|coordinates|no track|<trk>|<rte>/i);
  });

  it("returns 400 for JSON body missing the gpx field", async () => {
    const req = new Request("http://test.local/api/intersect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ wrong: "field" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/gpx/i);
  });

  it("returns 400 for unsupported content-type", async () => {
    const req = new Request("http://test.local/api/intersect", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "raw text",
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/content-type/i);
  });
});
