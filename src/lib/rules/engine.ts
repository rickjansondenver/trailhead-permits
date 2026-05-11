// Matrix engine. Inputs: TripProfile + GPX XML string. Outputs: MatrixOutput.
//
// Pipeline:
//   1. Parse GPX -> 2D LineString in EPSG:4326 (Round 1 module).
//   2. Spatial:
//        - intersectSurfaceManagement (Round 1) -> ordered segments
//        - separate queries for poi_library / tribal_lar intersects + states crossed
//   3. Resolve each segment's unit_nm to agency_units.code via the sub-unit
//      administration shim (unified primary FO/forest mappings + sub-designations).
//   4. Merge in county codes from the county-mapping shim, keyed off poi_intersects.
//   5. Build InterpreterContext.
//   6. evaluateTrigger over each registry rule; materialize a MatrixRow per firing rule.
//   7. Post-pass: emit DERIVED-ROSTER/WAIVER/TREAD-LIGHTLY when organized=true.
//   8. Detect coverage_gaps:
//        a. Segments whose unit_nm doesn't resolve to any agency_unit_code
//        b. Intersected agency_unit_codes that don't exist in the agency_units table
//   9. Sum estimated_total_cost_usd and return.

import type postgres from "postgres";
import { sql as defaultSql } from "@/lib/db/sql";
import {
  intersectSurfaceManagement,
  type GeoJsonLineString,
  type IntersectSegment,
} from "@/lib/gis/intersect";
import { parseGpxToLineString } from "@/lib/gpx/parse";
import type { TripProfile } from "@/lib/schemas/trip-profile";
import {
  getCountyMapping,
  getRegistry,
  getSubUnitAdmin,
} from "./registry";
import {
  type AgencyContact,
  type CoverageGap,
  type MatrixOutput,
  type MatrixRow,
  type Rule,
  type SubUnitAdmin,
  type CountyMapping,
} from "./schema";
import { evaluateTrigger, type InterpreterContext } from "./trigger";

// ────────────────────────────────────────────────────────────────────────
// Entry point
// ────────────────────────────────────────────────────────────────────────
export async function runMatrix(
  profile: TripProfile,
  gpxXml: string,
  client: postgres.Sql = defaultSql,
): Promise<MatrixOutput> {
  const lineString = parseGpxToLineString(gpxXml);

  const [segments, poi_intersects, states_crossed, tribal_lockout] =
    await Promise.all([
      intersectSurfaceManagement(client, lineString),
      detectPoiIntersects(client, lineString),
      detectStatesCrossed(client, lineString),
      detectTribalIntersect(client, lineString),
    ]);

  const subUnit = getSubUnitAdmin();
  const countyMap = getCountyMapping();
  const registry = getRegistry();

  const unitNmLookup = buildUnitNmLookup(subUnit);

  // Resolve segments to agency_unit codes (+ track unresolved for gap reporting)
  const codesFromSegments = new Set<string>();
  const unresolvedSegments: IntersectSegment[] = [];
  for (const s of segments) {
    if (!s.unit_nm) continue;
    const codes = unitNmLookup.get(s.unit_nm.toLowerCase());
    if (codes && codes.length > 0) {
      for (const c of codes) codesFromSegments.add(c);
    } else if (s.mang_name === "BLM" || s.mang_name === "USFS" || s.mang_name === "NPS") {
      // Only flag federal-managed segments. State/CITY/CNTY/etc. polygons
      // come back from SMA too; we don't author rules for them and don't
      // emit gaps for them.
      unresolvedSegments.push(s);
    }
  }

  // Add county codes derived from POI intersects
  const codesFromCounties = new Set<string>();
  for (const poi of poi_intersects) {
    const counties = countyMap.entries[poi];
    if (!counties) continue;
    for (const c of counties) codesFromCounties.add(c);
  }

  const allCodes = new Set<string>([
    ...codesFromSegments,
    ...codesFromCounties,
  ]);

  // Fetch contacts for every code we believe the route is associated with;
  // codes with no matching row in agency_units become coverage_gaps.
  const contacts = await fetchAgencyContacts(client, [...allCodes]);

  const coverage_gaps: CoverageGap[] = [];
  for (const s of unresolvedSegments) {
    coverage_gaps.push({
      unit_code: null,
      unit_name: s.unit_nm ?? "(null)",
      reason: `PAD-US ${s.mang_name ?? "unknown"} polygon's unit_nm not yet mapped to an agency_units.code: "${s.unit_nm}"`,
      contact: null,
    });
  }
  for (const code of allCodes) {
    if (!contacts.has(code)) {
      coverage_gaps.push({
        unit_code: code,
        unit_name: code,
        reason: `Referenced agency unit not yet seeded in agency_units: ${code}`,
        contact: null,
      });
    }
  }

  const ctx: InterpreterContext = {
    profile,
    segments,
    poi_intersects,
    derived: {
      states_crossed,
      agency_unit_codes_intersected: [...allCodes],
      tribal_lockout,
    },
  };

  // Evaluate rules and materialize matrix rows.
  const matrix: MatrixRow[] = [];
  for (const rule of registry.rules) {
    if (evaluateTrigger(rule.trigger, ctx)) {
      matrix.push(materialize(rule, profile));
    }
  }

  // Derived post-pass (always for organized groups). These are emitted by
  // engine code, not authored as registry rules (Decision 4).
  if (profile.organized) {
    matrix.push(...derivedRowsForOrganized(profile));
  }

  // Total cost: don't add "varies" / "none" rules — they have zero numeric cost
  // but the action text carries the range. estimated_cost_usd on those rows
  // is already 0, so a plain sum is fine.
  const estimated_total_cost_usd = matrix.reduce(
    (acc, r) => acc + r.estimated_cost_usd,
    0,
  );

  return {
    registry_version: registry.version,
    trip_profile_echo: profile,
    segments,
    matrix,
    estimated_total_cost_usd,
    tribal_lockout,
    coverage_gaps,
  };
}

// ────────────────────────────────────────────────────────────────────────
// Spatial probes
// ────────────────────────────────────────────────────────────────────────
async function detectPoiIntersects(
  client: postgres.Sql,
  line: GeoJsonLineString,
): Promise<string[]> {
  const geojsonText = JSON.stringify(line);
  // 100m buffer (geography) — POI centerlines and user routes are both
  // LineStrings; exact intersection is rare. DWithin catches "route runs
  // along POI" cases without false-positive matches on parallel roads.
  const rows = await client<{ name: string }[]>`
    SELECT name
    FROM poi_library
    WHERE ST_DWithin(
      ST_SetSRID(ST_GeomFromGeoJSON(${geojsonText}), 4326)::geography,
      centerline::geography,
      100
    )
  `;
  return rows.map((r) => r.name);
}

async function detectStatesCrossed(
  client: postgres.Sql,
  line: GeoJsonLineString,
): Promise<string[]> {
  const geojsonText = JSON.stringify(line);
  const rows = await client<{ state_nm: string | null }[]>`
    SELECT DISTINCT state_nm
    FROM surface_management_agency
    WHERE ST_Intersects(
      ST_SetSRID(ST_GeomFromGeoJSON(${geojsonText}), 4326),
      geom
    )
      AND state_nm IS NOT NULL
  `;
  return rows
    .map((r) => r.state_nm)
    .filter((s): s is string => typeof s === "string");
}

async function detectTribalIntersect(
  client: postgres.Sql,
  line: GeoJsonLineString,
): Promise<boolean> {
  const geojsonText = JSON.stringify(line);
  const rows = await client<{ n: number }[]>`
    SELECT 1 AS n
    FROM tribal_lar
    WHERE ST_Intersects(
      ST_SetSRID(ST_GeomFromGeoJSON(${geojsonText}), 4326),
      geom
    )
    LIMIT 1
  `;
  return rows.length > 0;
}

// ────────────────────────────────────────────────────────────────────────
// Sub-unit administration shim lookup
// ────────────────────────────────────────────────────────────────────────
function buildUnitNmLookup(subUnit: SubUnitAdmin): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const e of subUnit.entries) {
    map.set(e.padus_unit_nm.toLowerCase(), e.administered_by);
  }
  return map;
}

// ────────────────────────────────────────────────────────────────────────
// agency_units lookup for contact + existence
// ────────────────────────────────────────────────────────────────────────
async function fetchAgencyContacts(
  client: postgres.Sql,
  codes: string[],
): Promise<Map<string, AgencyContact>> {
  if (codes.length === 0) return new Map();
  const rows = await client<
    {
      code: string;
      contact_email: string | null;
      contact_phone: string | null;
      contact_address: string | null;
      raptor_url: string | null;
      hours: string | null;
    }[]
  >`
    SELECT code, contact_email, contact_phone, contact_address, raptor_url, hours
    FROM agency_units
    WHERE code = ANY(${codes})
  `;
  const map = new Map<string, AgencyContact>();
  for (const r of rows) {
    map.set(r.code, {
      email: r.contact_email,
      phone: r.contact_phone,
      address: r.contact_address,
      raptor_url: r.raptor_url,
      hours: r.hours,
    });
  }
  return map;
}

// ────────────────────────────────────────────────────────────────────────
// Row materialization
// ────────────────────────────────────────────────────────────────────────
function materialize(rule: Rule, profile: TripProfile): MatrixRow {
  // Multiplier
  let multiplier: number;
  let multiplierBasisOut: "vehicles" | "people" | null;
  switch (rule.multiplier_basis) {
    case "vehicles":
      multiplier = profile.party_size.vehicles;
      multiplierBasisOut = "vehicles";
      break;
    case "people":
      multiplier = profile.party_size.people;
      multiplierBasisOut = "people";
      break;
    case "flat":
      multiplier = 1;
      multiplierBasisOut = null;
      break;
  }

  // Cost
  let cost: number;
  const fee = rule.fee_usd ?? 0;
  switch (rule.fee_basis) {
    case "per_vehicle":
      cost = fee * profile.party_size.vehicles;
      break;
    case "per_person":
      cost = fee * profile.party_size.people;
      break;
    case "flat":
      cost = fee;
      break;
    case "varies":
    case "none":
      cost = 0;
      break;
  }

  const action = rule.action_template.replace(/\{N\}/g, multiplier.toString());

  return {
    rule_id: rule.id,
    kind: rule.kind,
    action,
    why: rule.why,
    jurisdiction: rule.jurisdiction,
    agency_unit_code: rule.agency_unit_code,
    deadline_offset_days: rule.deadline_offset_days,
    estimated_cost_usd: cost,
    fee_basis: rule.fee_basis,
    source_url: rule.source_url,
    last_verified: rule.last_verified,
    get_it_yourself_url: rule.get_it_yourself_url ?? null,
    multiplier: multiplierBasisOut === null ? null : multiplier,
    multiplier_basis: multiplierBasisOut,
    optional: rule.optional ?? false,
  };
}

// ────────────────────────────────────────────────────────────────────────
// Derived rows (post-pass for organized groups)
// ────────────────────────────────────────────────────────────────────────
function derivedRowsForOrganized(profile: TripProfile): MatrixRow[] {
  const today = new Date().toISOString().slice(0, 10);
  return [
    {
      rule_id: "DERIVED-ROSTER",
      kind: "derived",
      action: `Roster of ${profile.party_size.people} participants (driver's license numbers, emergency contacts)`,
      why:
        "Required by any USFS rule that escalates to FS-2700-3b (organized groups ≥75) and " +
        "by BLM SRP applications. Best practice for any organized OHV run regardless of agency.",
      jurisdiction: "Group leader (internal document)",
      agency_unit_code: null,
      deadline_offset_days: -7,
      estimated_cost_usd: 0,
      fee_basis: "none",
      source_url:
        "https://www.fs.usda.gov/managing-land/special-uses/recreation",
      last_verified: today,
      get_it_yourself_url: null,
      multiplier: profile.party_size.people,
      multiplier_basis: "people",
      optional: false,
    },
    {
      rule_id: "DERIVED-WAIVER",
      kind: "derived",
      action: `${profile.party_size.people}× Waiver of liability (one per participant)`,
      why:
        "Enforceable for recreational activities in CO and UT. Standard practice for any " +
        "organized OHV run; protects the group leader from claims arising during the trip.",
      jurisdiction: "Group leader (internal document)",
      agency_unit_code: null,
      deadline_offset_days: 0,
      estimated_cost_usd: 0,
      fee_basis: "none",
      source_url: "https://www.law.cornell.edu/wex/release_of_liability",
      last_verified: today,
      get_it_yourself_url: null,
      multiplier: profile.party_size.people,
      multiplier_basis: "people",
      optional: false,
    },
    {
      rule_id: "DERIVED-TREAD-LIGHTLY",
      kind: "derived",
      action: "Tread Lightly! pledge",
      why:
        "Voluntary land-stewardship pledge. Positive signal to land managers and supports " +
        "continued access to OHV-designated routes.",
      jurisdiction: "Tread Lightly! Inc. (national NGO)",
      agency_unit_code: null,
      deadline_offset_days: 0,
      estimated_cost_usd: 0,
      fee_basis: "none",
      source_url: "https://treadlightly.org/",
      last_verified: today,
      get_it_yourself_url: "https://treadlightly.org/get-involved/take-the-pledge/",
      multiplier: null,
      multiplier_basis: null,
      optional: true,
    },
  ];
}

// Re-export shim types so callers don't have to import schema.ts directly.
export type { CountyMapping };
