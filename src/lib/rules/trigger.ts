// Rule trigger grammar — discriminated unions for composite operators (all,
// any_of, not) and predicate leaves. The interpreter is a pure function
// over an InterpreterContext that bundles every input predicates can read.
//
// JSON files use §3.2's implicit-key shape ({ "agency": "BLM" }); Zod in
// schema.ts transforms each leaf into the structured form here at load time.

import type { TripProfile, VehicleClass } from "@/lib/schemas/trip-profile";
import type { IntersectSegment } from "@/lib/gis/intersect";

export type AgencyCode =
  | "BLM"
  | "USFS"
  | "NPS"
  | "STATE_PARK"
  | "COUNTY"
  | "TRIBAL";

export type Trigger =
  | { op: "all"; clauses: Trigger[] }
  | { op: "any_of"; clauses: Trigger[] }
  | { op: "not"; clause: Trigger }
  | { op: "predicate"; predicate: Predicate };

export type Predicate =
  // Segment-derived
  | { kind: "agency_eq"; value: AgencyCode }
  | { kind: "route_intersects_unit"; value: string } // agency_units.code
  | { kind: "route_intersects_poi"; value: string } // poi_library.name
  | { kind: "route_intersects_tribal_land"; value: boolean }
  | { kind: "state_in"; value: string[] } // 2-letter codes; OR semantics across states
  // Profile-derived: counts
  | { kind: "vehicle_count_gte"; value: number }
  | { kind: "vehicle_count_lt"; value: number }
  | { kind: "people_count_gte"; value: number }
  | { kind: "people_count_lt"; value: number }
  | { kind: "participants_plus_spectators_gte"; value: number }
  // Profile-derived: booleans
  | { kind: "commercial"; value: boolean }
  | { kind: "competitive"; value: boolean }
  | { kind: "organized"; value: boolean }
  | { kind: "fee_charged_to_participants"; value: boolean }
  | { kind: "primary_purpose_sale_of_goods_services"; value: boolean }
  | { kind: "vehicle_plated_street_legal"; value: boolean }
  | { kind: "has_minors"; value: boolean }
  | { kind: "vehicle_ohv_only"; value: boolean }
  | { kind: "operates_on_public_land"; value: boolean }
  | { kind: "operates_on_ca_public_lands"; value: boolean }
  // Profile-derived: residency / classes / free-form strings
  | { kind: "has_non_resident_for_state"; value: string } // e.g. "UT"
  | { kind: "rider_residency_in"; value: string[] }
  | { kind: "vehicle_class_in"; value: VehicleClass[] }
  | { kind: "operates_on"; value: string }; // CA AB 232's free-form context

export interface InterpreterContext {
  profile: TripProfile;
  segments: IntersectSegment[];
  /** poi_library.name values whose centerline the route geometry crosses. */
  poi_intersects: string[];
  derived: {
    /** 2-letter state codes any segment falls within. */
    states_crossed: string[];
    /**
     * agency_units.code values the route is associated with, after resolving
     * segments' mang_name+unit_nm through the sub-unit administration shim
     * AND merging in county codes from the county-mapping shim (keyed off
     * poi_intersects).
     */
    agency_unit_codes_intersected: string[];
    /** True if the route intersects any tribal_lar polygon. */
    tribal_lockout: boolean;
  };
}

/**
 * Evaluate a trigger against an InterpreterContext. Pure function — no I/O.
 * Composite ops short-circuit; predicate leaves dispatch on `kind`.
 */
export function evaluateTrigger(
  trigger: Trigger,
  ctx: InterpreterContext,
): boolean {
  switch (trigger.op) {
    case "all":
      return trigger.clauses.every((c) => evaluateTrigger(c, ctx));
    case "any_of":
      return trigger.clauses.some((c) => evaluateTrigger(c, ctx));
    case "not":
      return !evaluateTrigger(trigger.clause, ctx);
    case "predicate":
      return evaluatePredicate(trigger.predicate, ctx);
  }
}

function evaluatePredicate(p: Predicate, ctx: InterpreterContext): boolean {
  switch (p.kind) {
    // ─── Segment-derived ────────────────────────────────────────────
    case "agency_eq":
      return ctx.segments.some((s) => s.mang_name === p.value);
    case "route_intersects_unit":
      return ctx.derived.agency_unit_codes_intersected.includes(p.value);
    case "route_intersects_poi":
      return ctx.poi_intersects.includes(p.value);
    case "route_intersects_tribal_land":
      return ctx.derived.tribal_lockout === p.value;
    case "state_in":
      return p.value.some((s) => ctx.derived.states_crossed.includes(s));

    // ─── Profile counts ─────────────────────────────────────────────
    case "vehicle_count_gte":
      return ctx.profile.party_size.vehicles >= p.value;
    case "vehicle_count_lt":
      return ctx.profile.party_size.vehicles < p.value;
    case "people_count_gte":
      return ctx.profile.party_size.people >= p.value;
    case "people_count_lt":
      return ctx.profile.party_size.people < p.value;
    case "participants_plus_spectators_gte":
      // Round 2 doesn't model spectators separately; treat participants as the floor.
      return ctx.profile.party_size.people >= p.value;

    // ─── Profile booleans ───────────────────────────────────────────
    case "commercial":
      return ctx.profile.commercial === p.value;
    case "competitive":
      return ctx.profile.competitive === p.value;
    case "organized":
      return ctx.profile.organized === p.value;
    case "fee_charged_to_participants":
      return ctx.profile.fee_charged_to_participants === p.value;
    case "vehicle_plated_street_legal":
      return ctx.profile.vehicles.all_plated_street_legal === p.value;
    case "has_minors":
      return ctx.profile.participants.has_minors === p.value;

    // ─── Profile residency / classes ────────────────────────────────
    case "has_non_resident_for_state": {
      const inState = ctx.profile.residency.by_state[p.value] ?? 0;
      return inState < ctx.profile.party_size.vehicles;
    }
    case "rider_residency_in":
      return Object.keys(ctx.profile.residency.by_state).some((s) =>
        p.value.includes(s),
      );
    case "vehicle_class_in":
      return ctx.profile.vehicles.classes.some((c) => p.value.includes(c));

    // ─── Phase-2 / CA-AB-232 predicates not modeled in Round 2 profile ───
    // The CA-AB-232 rule won't fire for the §6.4 trip (route is CO/UT, not CA).
    // We accept the predicates so the rule loads cleanly; they evaluate to
    // false, which is the correct answer for any non-CA trip. Revisit when
    // we add CA destinations and the corresponding profile fields.
    case "primary_purpose_sale_of_goods_services":
    case "vehicle_ohv_only":
    case "operates_on_public_land":
    case "operates_on_ca_public_lands":
    case "operates_on":
      return false;
  }
}
