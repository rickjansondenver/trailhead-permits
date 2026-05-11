// Zod schema for the trip profile consumed by POST /api/matrix. Distinct from
// src/lib/schemas/trip.ts (the trips DB column schema). This shape mirrors the
// §6.1 free-text intake the matrix engine needs: party size, residency, vehicle
// classes, organized/commercial flags, dates.
//
// Round 2 refinement: residency.by_state must sum to party_size.vehicles.

import { z } from "zod";

export const VehicleClassSchema = z.enum([
  "FullSize_StreetLegal",
  "Type1_ATV",
  "Type2_UTV",
  "Type3_FullSize_NonStreetLegal",
  "OffHwyMotorcycle",
  "Snowmobile",
]);
export type VehicleClass = z.infer<typeof VehicleClassSchema>;

export const TripProfileSchema = z
  .object({
    start: z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      label: z.string().optional(),
    }),
    end: z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      label: z.string().optional(),
    }),
    dates: z.object({
      start_iso: z.string(),
      end_iso: z.string(),
    }),
    party_size: z.object({
      vehicles: z.number().int().positive(),
      people: z.number().int().positive(),
    }),
    commercial: z.boolean(),
    competitive: z.boolean(),
    organized: z.boolean(),
    fee_charged_to_participants: z.boolean(),
    vehicles: z.object({
      all_plated_street_legal: z.boolean(),
      classes: z.array(VehicleClassSchema).min(1),
    }),
    residency: z.object({
      // 2-letter state codes -> vehicle counts. Sum must equal party_size.vehicles.
      by_state: z.record(z.string(), z.number().int().nonnegative()),
    }),
    participants: z.object({
      has_minors: z.boolean(),
      has_operators_18_plus: z.boolean(),
    }),
  })
  .superRefine((data, ctx) => {
    const sum = Object.values(data.residency.by_state).reduce(
      (a, b) => a + b,
      0,
    );
    if (sum !== data.party_size.vehicles) {
      ctx.addIssue({
        code: "custom",
        path: ["residency", "by_state"],
        message: `residency.by_state sums to ${sum}, must equal party_size.vehicles (${data.party_size.vehicles})`,
      });
    }
    for (const k of Object.keys(data.residency.by_state)) {
      if (k.length !== 2) {
        ctx.addIssue({
          code: "custom",
          path: ["residency", "by_state", k],
          message: `state code '${k}' must be exactly 2 characters`,
        });
      }
    }
  });

export type TripProfile = z.infer<typeof TripProfileSchema>;
