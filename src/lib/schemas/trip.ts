// Zod schemas for the trip record. Shapes here are first-pass — refine as the matrix builder lands.
import { z } from "zod";

export const tripProfileSchema = z.object({
  partySize: z.number().int().positive().optional(),
  vehicleType: z.string().optional(),
  experience: z.enum(["beginner", "intermediate", "advanced"]).optional(),
}).passthrough();

export const waypointSchema = z.object({
  name: z.string(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  arriveAt: z.string().datetime().optional(),
});

export const tripRouteSchema = z.object({
  startDate: z.string().date().optional(),
  endDate: z.string().date().optional(),
  waypoints: z.array(waypointSchema).default([]),
}).passthrough();

export const jurisdictionSchema = z.object({
  agency: z.string(),                       // e.g. "USFS", "BLM", "NPS", "State"
  unit: z.string().optional(),              // e.g. "White River NF", "Moab Field Office"
  state: z.string().length(2).optional(),   // 2-letter state code
});

export const tripJurisdictionsSchema = z.array(jurisdictionSchema);

export const permitMatrixEntrySchema = z.object({
  jurisdiction: jurisdictionSchema,
  permitType: z.string(),                   // e.g. "Wilderness", "OHV", "Camping"
  required: z.boolean(),
  feeUSD: z.number().nonnegative().optional(),
  notes: z.string().optional(),
});

export const tripMatrixSchema = z.array(permitMatrixEntrySchema);

export const deadlineSchema = z.object({
  permitType: z.string(),
  jurisdiction: jurisdictionSchema,
  applyBy: z.string().date(),
  lotteryDraw: z.string().date().optional(),
  notes: z.string().optional(),
});

export const tripDeadlinesSchema = z.array(deadlineSchema);

export const tripStatusSchema = z.enum([
  "draft",
  "research",
  "matrix_built",
  "applied",
  "confirmed",
  "in_progress",
  "completed",
]);

export const tripTierSchema = z.enum(["free", "standard", "premium"]);

export const tripRecordSchema = z.object({
  id: z.string().uuid().optional(),
  profile: tripProfileSchema,
  route: tripRouteSchema,
  jurisdictions: tripJurisdictionsSchema,
  matrix: tripMatrixSchema,
  deadlines: tripDeadlinesSchema,
  status: tripStatusSchema,
  tier: tripTierSchema,
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
});
