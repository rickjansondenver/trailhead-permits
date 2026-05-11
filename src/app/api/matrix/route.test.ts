// Tests for POST /api/matrix. Hits the real DB to verify end-to-end behavior
// against loaded PostGIS data + the v2026Q2.json rules registry; skips when
// DATABASE_URL is absent (same pattern as load-all.test.ts and the intersect
// route test).

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { POST } from "./route";
import type { TripProfile } from "@/lib/schemas/trip-profile";
import type { MatrixOutput } from "@/lib/rules/schema";

const fixturePath = join(
  import.meta.dirname,
  "__fixtures__",
  "telluride-moab.gpx",
);
const telluride_moab_gpx = readFileSync(fixturePath, "utf8");

// build-plan-v1.md §6.1 trip profile: 12-vehicle club run Telluride -> Moab,
// late July 2026, non-commercial, 24 people total, all plated street-legal
// jeeps/broncos, 6 CO / 4 UT / 2 CA residents (by vehicles).
const PROFILE_6_4: TripProfile = {
  start: { lat: 37.9375, lng: -107.8123, label: "Telluride, CO" },
  end: { lat: 38.573, lng: -109.5498, label: "Moab, UT" },
  dates: { start_iso: "2026-07-24", end_iso: "2026-07-27" },
  party_size: { vehicles: 12, people: 24 },
  commercial: false,
  competitive: false,
  organized: true,
  fee_charged_to_participants: false,
  vehicles: {
    all_plated_street_legal: true,
    classes: ["FullSize_StreetLegal"],
  },
  residency: { by_state: { CO: 6, UT: 4, CA: 2 } },
  participants: { has_minors: false, has_operators_18_plus: true },
};

const skipDb = !process.env.DATABASE_URL;

describe.skipIf(skipDb)("POST /api/matrix — §6.4 corridor trip", () => {
  it("returns a 15-row matrix matching the §6.4 expected fire pattern", async () => {
    const req = new Request("http://test.local/api/matrix", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        gpx: telluride_moab_gpx,
        profile: PROFILE_6_4,
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const output = (await res.json()) as MatrixOutput;

    // 15 rows = 12 firing registry rules + 3 derived post-pass rows.
    //
    // NOTE: §6.4 of build-plan-v1.md lists 17 matrix rows. Decision 5 removes
    // 2 of those (UT-OHV-NONRES-2026 + UT-OHV-EDUCATION-COURSE-ADULT do NOT
    // fire for plated street-legal jeeps per §3.2's exemption), so the
    // expected count is 15 rather than 17.
    expect(output.matrix).toHaveLength(15);

    // Specific rule_ids that fire for §6.4. The corridor passes through:
    //   - CO Alpine Loop counties (San Miguel + Ouray + San Juan CO) via
    //     Imogene/Ophir/Last Dollar -> CO OHV permit + DL/insurance rule
    //   - BLM Moab FO (Rimrocker west + Moab arrival)
    //   - BLM Uncompahgre FO (Last Dollar + Rimrocker east)
    //   - USFS GMUG (Imogene, Ophir, Last Dollar fringes)
    //   - USFS Manti-La Sal (Rimrocker UT)
    //   - USFS San Juan NF (Ophir east side)
    //   - Grand County UT (Rimrocker arrival)
    //   - Plus the universal CO/UT insurance card + organized-group COI
    //   - Plus BLM Moab FO group-separation best practice
    //
    // BLM-GRAND-JCT-FO-COURTESY-NOTIFICATION does NOT fire — the fixture's
    // Rimrocker waypoints don't land in any Grand Junction FO polygon (and
    // no sub-designation on the route maps back to that FO via the shim).
    const firedIds = output.matrix.map((r) => r.rule_id).sort();
    expect(firedIds).toEqual(
      [
        "BLM-MOAB-FO-COURTESY-CONSULT",
        "BLM-MOAB-FO-GROUP-SEPARATION-BP",
        "BLM-UNCOMPAHGRE-FO-COURTESY-NOTIFICATION",
        "CO-OHV-COUNTY-LIABILITY-INSURANCE",
        "CO-OHV-PERMIT-ALPINE-LOOP",
        "COUNTY-CO-SAN-MIGUEL-SHERIFF-NOTIFICATION",
        "COUNTY-UT-GRAND-SHERIFF-NOTIFICATION",
        "DERIVED-ROSTER",
        "DERIVED-TREAD-LIGHTLY",
        "DERIVED-WAIVER",
        "K-K-COI-RECOMMENDATION",
        "USFS-GMUG-COURTESY-NOTIFICATION",
        "USFS-MTI-LASAL-COURTESY-NOTIFICATION",
        "USFS-SJN-COURTESY-NOTIFICATION",
        "VEHICLE-INSURANCE-CARD-REMINDER",
      ].sort(),
    );

    // Tribal lockout must be false for this corridor (no Navajo / Ute
    // Mountain Ute / other tribal LAR polygons on the route).
    expect(output.tribal_lockout).toBe(false);

    // Cost: only CO OHV Permit has a numeric per-vehicle fee that lands here.
    //   12 vehicles × $25.25 = $303.
    // The K&K COI is fee_basis="varies" (excluded from numeric total) and the
    // courtesy/notification rules are fee_basis="none". So the total is $303.
    expect(output.estimated_total_cost_usd).toBeCloseTo(303, 2);

    // Coverage gaps: must include COUNTY-CO-SAN-JUAN (Ophir Pass crosses it
    // per the POI shim; not seeded in agency_units). Decision 7 explicitly
    // expects this entry rather than a migration to add the seed.
    const gapCodes = output.coverage_gaps
      .map((g) => g.unit_code)
      .filter((c): c is string => typeof c === "string");
    expect(gapCodes).toContain("COUNTY-CO-SAN-JUAN");

    // Registry version sanity.
    expect(output.registry_version).toBe("v2026Q2");

    // trip_profile_echo round-trips the input.
    expect(output.trip_profile_echo.party_size.vehicles).toBe(12);
    expect(output.trip_profile_echo.party_size.people).toBe(24);
  });

  it("multiplier and fee_basis carry through to the row shape", async () => {
    const req = new Request("http://test.local/api/matrix", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        gpx: telluride_moab_gpx,
        profile: PROFILE_6_4,
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const output = (await res.json()) as MatrixOutput;

    const coOhv = output.matrix.find(
      (r) => r.rule_id === "CO-OHV-PERMIT-ALPINE-LOOP",
    );
    expect(coOhv).toBeDefined();
    expect(coOhv!.multiplier).toBe(12);
    expect(coOhv!.multiplier_basis).toBe("vehicles");
    expect(coOhv!.fee_basis).toBe("per_vehicle");
    expect(coOhv!.estimated_cost_usd).toBeCloseTo(303, 2);
    expect(coOhv!.action).toMatch(/^12×/);

    const roster = output.matrix.find((r) => r.rule_id === "DERIVED-ROSTER");
    expect(roster).toBeDefined();
    expect(roster!.kind).toBe("derived");
    expect(roster!.multiplier).toBe(24);
    expect(roster!.multiplier_basis).toBe("people");
  });
});

describe("POST /api/matrix — bad requests", () => {
  it("returns 400 for missing profile field", async () => {
    const req = new Request("http://test.local/api/matrix", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gpx: telluride_moab_gpx }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it("returns 400 for missing gpx field", async () => {
    const req = new Request("http://test.local/api/matrix", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: PROFILE_6_4 }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it("returns 400 for invalid profile (residency sum mismatch)", async () => {
    const bad = {
      ...PROFILE_6_4,
      residency: { by_state: { CO: 6, UT: 4, CA: 1 } }, // sums to 11, vehicles=12
    };
    const req = new Request("http://test.local/api/matrix", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gpx: telluride_moab_gpx, profile: bad }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/profile/i);
  });
});
