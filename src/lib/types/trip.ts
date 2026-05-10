// TypeScript types for the trip record, derived from Zod schemas (single source of truth).
import type { z } from "zod";
import type {
  tripProfileSchema,
  tripRouteSchema,
  waypointSchema,
  jurisdictionSchema,
  tripJurisdictionsSchema,
  permitMatrixEntrySchema,
  tripMatrixSchema,
  deadlineSchema,
  tripDeadlinesSchema,
  tripStatusSchema,
  tripTierSchema,
  tripRecordSchema,
} from "@/lib/schemas/trip";

export type TripProfile = z.infer<typeof tripProfileSchema>;
export type TripRoute = z.infer<typeof tripRouteSchema>;
export type Waypoint = z.infer<typeof waypointSchema>;
export type Jurisdiction = z.infer<typeof jurisdictionSchema>;
export type TripJurisdictions = z.infer<typeof tripJurisdictionsSchema>;
export type PermitMatrixEntry = z.infer<typeof permitMatrixEntrySchema>;
export type TripMatrix = z.infer<typeof tripMatrixSchema>;
export type Deadline = z.infer<typeof deadlineSchema>;
export type TripDeadlines = z.infer<typeof tripDeadlinesSchema>;
export type TripStatus = z.infer<typeof tripStatusSchema>;
export type TripTier = z.infer<typeof tripTierSchema>;
export type TripRecord = z.infer<typeof tripRecordSchema>;
