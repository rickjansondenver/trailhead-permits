// Zod schemas for the rules registry, shims, and matrix output. Parses
// §3.2's author-friendly implicit-key JSON (e.g. `{ "agency": "BLM" }`,
// `{ "field_office": "MOAB" }`) and transforms each leaf into the structured
// Trigger / Predicate form from trigger.ts, which is what the interpreter
// consumes.
//
// Rule schema covers the union of fields seen across §3.2's seven sample
// variants. Variant-specific fields (coi_required, min_fee_usd,
// post_use_report_required, …) pass through via `.passthrough()`; the engine
// doesn't render them in Round 2 but they're preserved for future use.

import { z } from "zod";
import type { Predicate, Trigger, AgencyCode } from "./trigger";

const AgencyCodeSchema = z.enum([
  "BLM",
  "USFS",
  "NPS",
  "STATE_PARK",
  "COUNTY",
  "TRIBAL",
]);

// ────────────────────────────────────────────────────────────────────────
// Predicate parsing — one z.object per implicit-key variant, each
// transforming into the structured Predicate shape.
// ────────────────────────────────────────────────────────────────────────
const PredicateSchema: z.ZodType<Predicate> = z.union([
  // agency: AgencyCode → agency_eq
  z
    .object({ agency: AgencyCodeSchema })
    .strict()
    .transform((v) => ({ kind: "agency_eq" as const, value: v.agency as AgencyCode })),
  // field_office: "MOAB" → route_intersects_unit "BLM-MOAB-FO" (§3.2 shorthand)
  z
    .object({ field_office: z.string().min(1) })
    .strict()
    .transform((v) => ({
      kind: "route_intersects_unit" as const,
      value: `BLM-${v.field_office}-FO`,
    })),
  // explicit unit code
  z
    .object({ route_intersects_unit: z.string().min(1) })
    .strict()
    .transform((v) => ({
      kind: "route_intersects_unit" as const,
      value: v.route_intersects_unit,
    })),
  // §3.2 POI shorthand
  z
    .object({ route_intersects: z.string().min(1) })
    .strict()
    .transform((v) => ({
      kind: "route_intersects_poi" as const,
      value: v.route_intersects,
    })),
  z
    .object({ route_intersects_poi: z.string().min(1) })
    .strict()
    .transform((v) => ({
      kind: "route_intersects_poi" as const,
      value: v.route_intersects_poi,
    })),
  z
    .object({ route_intersects_tribal_land: z.boolean() })
    .strict()
    .transform((v) => ({
      kind: "route_intersects_tribal_land" as const,
      value: v.route_intersects_tribal_land,
    })),
  z
    .object({ state_in: z.array(z.string().length(2)) })
    .strict()
    .transform((v) => ({ kind: "state_in" as const, value: v.state_in })),

  // counts
  z
    .object({ vehicle_count_gte: z.number() })
    .strict()
    .transform((v) => ({
      kind: "vehicle_count_gte" as const,
      value: v.vehicle_count_gte,
    })),
  z
    .object({ vehicle_count_lt: z.number() })
    .strict()
    .transform((v) => ({
      kind: "vehicle_count_lt" as const,
      value: v.vehicle_count_lt,
    })),
  z
    .object({ people_count_gte: z.number() })
    .strict()
    .transform((v) => ({
      kind: "people_count_gte" as const,
      value: v.people_count_gte,
    })),
  z
    .object({ people_count_lt: z.number() })
    .strict()
    .transform((v) => ({
      kind: "people_count_lt" as const,
      value: v.people_count_lt,
    })),
  z
    .object({ participants_plus_spectators_gte: z.number() })
    .strict()
    .transform((v) => ({
      kind: "participants_plus_spectators_gte" as const,
      value: v.participants_plus_spectators_gte,
    })),

  // booleans
  z
    .object({ commercial: z.boolean() })
    .strict()
    .transform((v) => ({ kind: "commercial" as const, value: v.commercial })),
  z
    .object({ competitive: z.boolean() })
    .strict()
    .transform((v) => ({ kind: "competitive" as const, value: v.competitive })),
  z
    .object({ organized: z.boolean() })
    .strict()
    .transform((v) => ({ kind: "organized" as const, value: v.organized })),
  z
    .object({ fee_charged_to_participants: z.boolean() })
    .strict()
    .transform((v) => ({
      kind: "fee_charged_to_participants" as const,
      value: v.fee_charged_to_participants,
    })),
  z
    .object({ primary_purpose_sale_of_goods_services: z.boolean() })
    .strict()
    .transform((v) => ({
      kind: "primary_purpose_sale_of_goods_services" as const,
      value: v.primary_purpose_sale_of_goods_services,
    })),
  z
    .object({ vehicle_plated_street_legal: z.boolean() })
    .strict()
    .transform((v) => ({
      kind: "vehicle_plated_street_legal" as const,
      value: v.vehicle_plated_street_legal,
    })),
  z
    .object({ has_minors: z.boolean() })
    .strict()
    .transform((v) => ({ kind: "has_minors" as const, value: v.has_minors })),
  z
    .object({ vehicle_ohv_only: z.boolean() })
    .strict()
    .transform((v) => ({
      kind: "vehicle_ohv_only" as const,
      value: v.vehicle_ohv_only,
    })),
  z
    .object({ operates_on_public_land: z.boolean() })
    .strict()
    .transform((v) => ({
      kind: "operates_on_public_land" as const,
      value: v.operates_on_public_land,
    })),
  z
    .object({ operates_on_ca_public_lands: z.boolean() })
    .strict()
    .transform((v) => ({
      kind: "operates_on_ca_public_lands" as const,
      value: v.operates_on_ca_public_lands,
    })),

  // residency / classes / free-form strings
  // §3.2 spells this as { rider_residency: "non_UT" } meaning "trip has ≥1
  // rider whose residency is NOT UT". Map to structured has_non_resident_for_state.
  z
    .object({ rider_residency: z.string().regex(/^non_[A-Z]{2}$/) })
    .strict()
    .transform((v) => ({
      kind: "has_non_resident_for_state" as const,
      value: v.rider_residency.slice(4),
    })),
  z
    .object({ rider_residency_in: z.array(z.string()) })
    .strict()
    .transform((v) => ({
      kind: "rider_residency_in" as const,
      value: v.rider_residency_in,
    })),
  z
    .object({
      vehicle_class_in: z.array(
        z.enum([
          "FullSize_StreetLegal",
          "Type1_ATV",
          "Type2_UTV",
          "Type3_FullSize_NonStreetLegal",
          "OffHwyMotorcycle",
          "Snowmobile",
        ]),
      ),
    })
    .strict()
    .transform((v) => ({
      kind: "vehicle_class_in" as const,
      value: v.vehicle_class_in,
    })),
  z
    .object({ operates_on: z.string() })
    .strict()
    .transform((v) => ({ kind: "operates_on" as const, value: v.operates_on })),
]);

// ────────────────────────────────────────────────────────────────────────
// Trigger parsing — recursive via z.lazy. Composite ops first (more specific
// shapes), predicate fallback last.
// ────────────────────────────────────────────────────────────────────────
export const TriggerSchema: z.ZodType<Trigger> = z.lazy(() =>
  z.union([
    z
      .object({ all: z.array(TriggerSchema) })
      .strict()
      .transform((v) => ({ op: "all" as const, clauses: v.all })),
    z
      .object({ any_of: z.array(TriggerSchema) })
      .strict()
      .transform((v) => ({ op: "any_of" as const, clauses: v.any_of })),
    z
      .object({ not: TriggerSchema })
      .strict()
      .transform((v) => ({ op: "not" as const, clause: v.not })),
    PredicateSchema.transform((p) => ({
      op: "predicate" as const,
      predicate: p,
    })),
  ]),
);

// ────────────────────────────────────────────────────────────────────────
// Rule
// ────────────────────────────────────────────────────────────────────────
export const RuleKindSchema = z.enum([
  "permit",
  "advisory",
  "courtesy",
  "derived",
  "lockout",
]);
export type RuleKind = z.infer<typeof RuleKindSchema>;

export const FeeBasisSchema = z.enum([
  "per_vehicle",
  "per_person",
  "flat",
  "varies",
  "none",
]);
export type FeeBasis = z.infer<typeof FeeBasisSchema>;

export const MultiplierBasisSchema = z.enum(["vehicles", "people", "flat"]);
export type MultiplierBasis = z.infer<typeof MultiplierBasisSchema>;

export const RuleSchema = z
  .object({
    id: z.string().min(1),
    jurisdiction: z.string().min(1),
    agency_unit_code: z.string().min(1).nullable(),
    kind: RuleKindSchema,
    trigger: TriggerSchema,

    // Display
    action_template: z.string().min(1),
    why: z.string().min(1),

    // Multiplier
    multiplier_basis: MultiplierBasisSchema,

    // Fee
    fee_basis: FeeBasisSchema,
    fee_usd: z.number().nullable(),

    // Deadline: negative offset = days before trip start; null = no deadline
    deadline_offset_days: z.number().int().nullable(),

    // Sourcing
    source_url: z.string().min(1),
    last_verified: z.string().min(1),

    // Optional flags
    optional: z.boolean().default(false),
    get_it_yourself_url: z.string().nullable().optional(),
  })
  // Preserve §3.2 variant fields (coi_required, min_fee_usd, post_use_report_required, etc.)
  // We don't render them in Round 2 but they're authoritative source data for later phases.
  .passthrough();

export type Rule = z.infer<typeof RuleSchema>;

export const RegistrySchema = z.object({
  _meta: z.record(z.string(), z.unknown()).optional(),
  version: z.string().min(1),
  rules: z.array(RuleSchema).min(1),
});

export type Registry = z.infer<typeof RegistrySchema>;

// ────────────────────────────────────────────────────────────────────────
// Shims
// ────────────────────────────────────────────────────────────────────────
//
// County-mapping shim shape:
//   { "_meta": {...}, "POI name": ["COUNTY-XX-YYY", ...], ... }
// Parse into { _meta?, entries: { [poi_name]: county_codes[] } }.
export const CountyMappingSchema = z
  .record(z.string(), z.unknown())
  .transform((obj, ctx) => {
    const meta = obj["_meta"];
    const entries: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === "_meta") continue;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
        ctx.addIssue({
          code: "custom",
          path: [k],
          message: "value must be string[]",
        });
        return z.NEVER;
      }
      entries[k] = v as string[];
    }
    return {
      _meta: meta as Record<string, unknown> | undefined,
      entries,
    };
  });

export type CountyMapping = z.infer<typeof CountyMappingSchema>;

// Sub-unit administration shim shape:
//   {
//     "_meta": {...},
//     "entries": [
//       { padus_unit_nm, administered_by[], source_url, last_verified },
//       ...
//     ]
//   }
export const SubUnitEntrySchema = z.object({
  padus_unit_nm: z.string().min(1),
  administered_by: z.array(z.string().min(1)).min(1),
  source_url: z.string().min(1),
  last_verified: z.string().min(1),
});

export const SubUnitAdminSchema = z.object({
  _meta: z.record(z.string(), z.unknown()).optional(),
  entries: z.array(SubUnitEntrySchema),
});

export type SubUnitAdmin = z.infer<typeof SubUnitAdminSchema>;
export type SubUnitEntry = z.infer<typeof SubUnitEntrySchema>;

// ────────────────────────────────────────────────────────────────────────
// Engine output shapes
// ────────────────────────────────────────────────────────────────────────
export interface MatrixRow {
  rule_id: string;
  kind: RuleKind;
  action: string;
  why: string;
  jurisdiction: string;
  agency_unit_code: string | null;
  deadline_offset_days: number | null;
  estimated_cost_usd: number;
  fee_basis: FeeBasis;
  source_url: string;
  last_verified: string;
  get_it_yourself_url: string | null;
  multiplier: number | null;
  multiplier_basis: "vehicles" | "people" | null;
  optional: boolean;
}

export interface AgencyContact {
  email: string | null;
  phone: string | null;
  address: string | null;
  raptor_url: string | null;
  hours: string | null;
}

export interface CoverageGap {
  unit_code: string | null;
  unit_name: string;
  reason: string;
  contact: AgencyContact | null;
}

import type { TripProfile } from "@/lib/schemas/trip-profile";
import type { IntersectSegment } from "@/lib/gis/intersect";

export interface MatrixOutput {
  registry_version: string;
  trip_profile_echo: TripProfile;
  segments: IntersectSegment[];
  matrix: MatrixRow[];
  estimated_total_cost_usd: number;
  tribal_lockout: boolean;
  coverage_gaps: CoverageGap[];
}
